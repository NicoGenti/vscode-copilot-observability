-- Synthetic fixture for `%USERPROFILE%/.copilot/session-store.db` (DR-12).
-- __schemaVersion: 10
-- __originStore: copilot-cli
-- Card 019 Phase 3 CLI session-state enrichment. Structural columns only; one
-- Card 022 Phase 1 synthetic usage row carries the subagent `agent_id` so the
-- request.agentId join with the invocation row is observable. Every value is a
-- synthetic placeholder.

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
  ('2a2a2a2a-3333-4444-8555-666666666666', 'C:/work/synthetic-subagents', 'synthetic-org/synthetic-subagents', 'cli', 'main', NULL, '2026-02-02T10:00:00.000Z', '2026-02-02T10:00:15.000Z'),
  ('3b3b3b3b-4444-4555-8666-777777777777', 'C:/work/synthetic-usage-record', 'synthetic-org/synthetic-usage-record', 'cli', 'main', NULL, '2026-02-02T11:00:00.000Z', '2026-02-02T11:00:06.000Z');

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

INSERT INTO assistant_usage_events (id, session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens, created_at, event_id) VALUES
  (1, '2a2a2a2a-3333-4444-8555-666666666666', 0, 'synthetic-cli-agent', NULL, 'synthetic-model-cli', 100, 20, '2026-02-02T10:00:06.000Z', 'synthetic-usage-event-1');
