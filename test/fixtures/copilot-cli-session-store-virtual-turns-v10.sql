-- Synthetic fixture for `%USERPROFILE%/.copilot/session-store.db` (DR-12).
-- __schemaVersion: 10
-- __originStore: copilot-cli
-- Card 015 Phase 2 virtual-turn cases. Structural columns only: no turn/search/
-- content table is created and every value is a synthetic placeholder.
--
--   Content session <C7A1> (events from `session-state-content-v1`):
--     turn 0: 4 usage rows inside the J3 1 s window of event-turn 1;
--       it spans synthetic-model-1/2 and its waits SUM to 32 500 ms while
--       every single row stays below the 30 000 ms default wait budget
--     turn 1: 3 usage rows inside the window of event-turn 2
--     turn 2: 1 row 4 minutes away from every event = the 49-unmatched
--             simulation (metric-only, never step-attributed)
--     mixed `agent_id` (main + sub agents) so no per-agent sample is implied
--   Content-free session <D8B8>: 3 rows over 2 turns and NO session-state
--     directory, pinning the byte-identical per-usage-row fallback.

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
  ('c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 'C:/work/synthetic-virtual-turns', 'synthetic-org/synthetic-virtual-turns', 'cli', 'main', NULL, '2026-02-01T10:00:00.000Z', '2026-02-01T10:10:00.000Z'),
  ('d8b8b8b8-0000-4000-8000-000000000008', 'C:/work/synthetic-virtual-fallback', 'synthetic-org/synthetic-virtual-fallback', 'cli', 'main', NULL, '2026-02-01T09:00:00.000Z', '2026-02-01T09:10:00.000Z');

INSERT INTO assistant_usage_events (id, session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, request_multiplier, duration_ms, time_to_first_token_ms, inter_token_latency_ms, initiator, api_endpoint, reasoning_effort, finish_reason, content_filter_triggered, token_details_json, created_at, output_ttft_ms, copilot_usage_model, event_id) VALUES
  (1, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 0, 'synthetic-agent-main', NULL, 'synthetic-model-1', 100, 10, 0, 0, 5, 0, 1.0, 1000, 8000, 10, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:00:05.500Z', 205.0, 'synthetic-usage-model', 'virtual-turn-event-1'),
  (2, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 0, 'synthetic-agent-main', NULL, 'synthetic-model-1', 20, 2, 0, 0, 0, 0, 1.0, 200, 9000, 5, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:00:05.900Z', 55.0, 'synthetic-usage-model', 'virtual-turn-event-2'),
  (3, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 0, 'synthetic-agent-sub-1', NULL, 'synthetic-model-2', 30, 3, 10, 0, 0, 0, 1.0, 300, 8500, 6, 'agent', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:00:10.400Z', 65.0, 'synthetic-usage-model', 'virtual-turn-event-3'),
  (4, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 0, 'synthetic-agent-main', NULL, 'synthetic-model-1', 50, 5, 0, 0, 2, 0, 1.0, 500, 7000, 9, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:00:12.400Z', 95.0, 'synthetic-usage-model', 'virtual-turn-event-4'),
  (5, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 1, 'synthetic-agent-main', NULL, 'synthetic-model-2', 10, 1, 0, 0, 1, 0, 1.0, 100, 20, 2, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:01:00.500Z', 25.0, 'synthetic-usage-model', 'virtual-turn-event-5'),
  (6, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 1, 'synthetic-agent-sub-2', 'synthetic-tool-call-2', 'synthetic-model-2', 40, 4, 5, 0, 0, 0, 1.0, 400, 80, 8, 'agent', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:01:02.300Z', 85.0, 'synthetic-usage-model', 'virtual-turn-event-6'),
  (7, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 1, 'synthetic-agent-main', NULL, 'synthetic-model-2', 25, 2, 0, 0, 3, 0, 1.0, 250, 55, 5, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:01:04.700Z', 60.0, 'synthetic-usage-model', 'virtual-turn-event-7'),
  (8, 'c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f', 2, 'synthetic-agent-main', NULL, 'synthetic-model-1', 5, 1, 0, 0, 0, 0, 1.0, 50, 10, 1, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:05:00.000Z', 12.0, 'synthetic-usage-model', 'virtual-turn-event-8'),
  (9, 'd8b8b8b8-0000-4000-8000-000000000008', 0, 'synthetic-agent-main', NULL, 'synthetic-model-1', 7, 1, 0, 0, 0, 0, 1.0, 70, 14, 2, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T09:00:00.000Z', 16.0, 'synthetic-usage-model', 'fallback-event-1'),
  (10, 'd8b8b8b8-0000-4000-8000-000000000008', 0, 'synthetic-agent-main', NULL, 'synthetic-model-1', 3, 1, 0, 0, 0, 0, 1.0, 30, 6, 1, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T09:00:30.000Z', 8.0, 'synthetic-usage-model', 'fallback-event-2'),
  (11, 'd8b8b8b8-0000-4000-8000-000000000008', 1, 'synthetic-agent-sub-1', NULL, 'synthetic-model-2', 4, 2, 0, 0, 0, 0, 1.0, 40, 9, 1, 'agent', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T09:05:00.000Z', 11.0, 'synthetic-usage-model', 'fallback-event-3');