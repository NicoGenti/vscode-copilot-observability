-- Synthetic fixture for `%USERPROFILE%/.copilot/session-store.db` (DR-12).
-- __schemaVersion: 10
-- __originStore: copilot-cli
-- Card 019 Phase 4 `system.message` carrier fixture. Structural columns only;
-- every value is a synthetic placeholder.

CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version (version) VALUES (10);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT,
  repository TEXT,
  host_type TEXT,
  branch TEXT,
  summary TEXT,
  created_at TEXT,
  updated_at TEXT
);

INSERT INTO sessions (id, cwd, repository, host_type, branch, summary, created_at, updated_at) VALUES
  ('8d8d8d8d-1111-4222-8333-444444444444', 'C:/work/synthetic-cli-system-project', 'synthetic-org/synthetic-system-repo', 'cli', 'main', NULL, '2026-02-02T10:00:00.000Z', '2026-02-02T10:00:15.000Z');

CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY,
  session_id TEXT,
  turn_index INTEGER,
  agent_id TEXT,
  parent_tool_call_id TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_nano_aiu INTEGER,
  request_multiplier REAL,
  duration_ms INTEGER,
  time_to_first_token_ms INTEGER,
  inter_token_latency_ms INTEGER,
  initiator TEXT,
  api_endpoint TEXT,
  reasoning_effort TEXT,
  finish_reason TEXT,
  content_filter_triggered INTEGER,
  token_details_json TEXT,
  created_at TEXT,
  output_ttft_ms REAL,
  copilot_usage_model TEXT,
  event_id TEXT
);

INSERT INTO assistant_usage_events (
  id, session_id, turn_index, agent_id, model,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
  duration_ms, time_to_first_token_ms, created_at, event_id
) VALUES
  (1, '8d8d8d8d-1111-4222-8333-444444444444', 0, 'synthetic-agent-1', 'synthetic-model-1', 10, 2, 0, 0, 0, 500, 100, '2026-02-02T10:00:05.800Z', 'system-usage-1');
