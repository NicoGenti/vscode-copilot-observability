-- Synthetic fixture for `%USERPROFILE%/.copilot/session-store.db` (DR-12).
-- __schemaVersion: 10
-- __originStore: copilot-cli
-- Structural columns only: no turn/search/content-bearing table is created and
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

INSERT INTO sessions (id, cwd, repository, host_type, branch, summary, created_at, updated_at) VALUES
  ('cli-session-1', 'C:/work/synthetic-cli-project', 'synthetic-org/synthetic-cli-repo', 'cli', 'synthetic-branch', NULL, '2026-01-04T05:06:07.000Z', '2026-01-04T05:36:07.000Z'),
  ('cli-session-2', NULL, NULL, 'cli', NULL, NULL, '2026-01-05T06:07:08.000Z', '2026-01-05T06:17:08.000Z');

INSERT INTO assistant_usage_events (id, session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, request_multiplier, duration_ms, time_to_first_token_ms, inter_token_latency_ms, initiator, api_endpoint, reasoning_effort, finish_reason, content_filter_triggered, token_details_json, created_at, output_ttft_ms, copilot_usage_model, event_id) VALUES
  (1, 'cli-session-1', 0, 'synthetic-cli-agent', NULL, 'synthetic-model', 100, 20, 0, 0, 5, 0, 1.0, 1200, 200, 10, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-01-04T05:06:07.000Z', 210.5, 'synthetic-usage-model', 'usage-event-1'),
  (2, 'cli-session-1', 1, 'synthetic-cli-agent', 'call-parent-1', 'synthetic-model', 200, 40, 10, 2, 0, 0, 1.0, 900, 150, 8, 'agent', NULL, 'medium', 'stop', 0, NULL, '2026-01-04T05:10:07.000Z', 160.5, 'synthetic-usage-model', 'usage-event-2'),
  (3, 'cli-session-2', 0, 'synthetic-cli-agent', NULL, 'synthetic-model-2', 50, 10, 0, 0, 0, 0, 1.0, 400, 90, 5, 'user', NULL, 'low', 'stop', 0, NULL, '2026-01-05T06:07:08.000Z', 95.0, 'synthetic-usage-model', 'usage-event-3');
