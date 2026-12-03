-- Synthetic fixture for `%USERPROFILE%/.copilot/session-store.db` (DR-12).
-- __schemaVersion: 10
-- __originStore: copilot-cli
-- Card 014 Phase 1 join cases. Structural columns only: no turn/search/content
-- table is created and every value is a synthetic placeholder.
--
--   Fixture A: 3 usage rows under <SDK_A> + a `sessions` row for <SDK_A>
--              (worst case SC4; the merge itself lands in Phase 2)
--   Fixture B: 2 usage rows under the coincident session uuid <B>
--   Fixture C: 1 usage row under each fallback session uuid <C1..C3>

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
  ('b2b2b2b2-0000-4000-8000-000000000002', 'C:/work/synthetic-join-a', 'synthetic-org/synthetic-join-a', 'cli', 'main', NULL, '2026-02-01T10:00:00.000Z', '2026-02-01T10:30:00.000Z'),
  ('c3c3c3c3-0000-4000-8000-000000000003', 'C:/work/synthetic-join-b', 'synthetic-org/synthetic-join-b', 'cli', 'main', NULL, '2026-02-02T10:00:00.000Z', '2026-02-02T10:30:00.000Z'),
  ('d4d4d4d4-0000-4000-8000-000000000004', 'C:/work/synthetic-join-c1', 'synthetic-org/synthetic-join-c1', 'cli', 'main', NULL, '2026-02-03T10:00:00.000Z', '2026-02-03T10:30:00.000Z'),
  ('e5e5e5e5-0000-4000-8000-000000000005', 'C:/work/synthetic-join-c2', 'synthetic-org/synthetic-join-c2', 'cli', 'main', NULL, '2026-02-04T10:00:00.000Z', '2026-02-04T10:30:00.000Z'),
  ('f6f6f6f6-0000-4000-8000-000000000006', 'C:/work/synthetic-join-c3', 'synthetic-org/synthetic-join-c3', 'cli', 'main', NULL, '2026-02-05T10:00:00.000Z', '2026-02-05T10:30:00.000Z');

INSERT INTO assistant_usage_events (id, session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, request_multiplier, duration_ms, time_to_first_token_ms, inter_token_latency_ms, initiator, api_endpoint, reasoning_effort, finish_reason, content_filter_triggered, token_details_json, created_at, output_ttft_ms, copilot_usage_model, event_id) VALUES
  (1, 'b2b2b2b2-0000-4000-8000-000000000002', 0, 'synthetic-agent-main', NULL, 'synthetic-model', 100, 20, 0, 0, 5, 0, 1.0, 1200, 200, 10, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:00:00.000Z', 210.5, 'synthetic-usage-model', 'join-a-event-1'),
  (2, 'b2b2b2b2-0000-4000-8000-000000000002', 1, 'synthetic-agent-sub-1', 'call-a-parent-1', 'synthetic-model', 200, 40, 10, 2, 0, 0, 1.0, 900, 150, 8, 'agent', NULL, 'medium', 'stop', 0, NULL, '2026-02-01T10:05:00.000Z', 160.5, 'synthetic-usage-model', NULL),
  (3, 'b2b2b2b2-0000-4000-8000-000000000002', 2, 'synthetic-agent-sub-2', NULL, 'synthetic-model-2', 50, 10, 0, 0, 0, 0, 1.0, 400, 90, 5, 'agent', NULL, 'low', 'stop', 0, NULL, '2026-02-01T10:10:00.000Z', 95.0, 'synthetic-usage-model', NULL),
  (4, 'c3c3c3c3-0000-4000-8000-000000000003', 0, 'synthetic-agent-main', NULL, 'synthetic-model', 100, 20, 0, 0, 0, 0, 1.0, 1000, 180, 9, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-02T10:00:00.000Z', 190.0, 'synthetic-usage-model', 'join-b-event-1'),
  (5, 'c3c3c3c3-0000-4000-8000-000000000003', 1, 'synthetic-agent-main', NULL, 'synthetic-model', 60, 12, 0, 0, 0, 0, 1.0, 700, 120, 7, 'user', NULL, 'medium', 'stop', 0, NULL, '2026-02-02T10:05:00.000Z', 130.0, 'synthetic-usage-model', 'join-b-event-2'),
  (6, 'd4d4d4d4-0000-4000-8000-000000000004', 0, 'synthetic-agent-main', NULL, 'synthetic-model', 30, 6, 0, 0, 0, 0, 1.0, 300, 60, 4, 'user', NULL, 'low', 'stop', 0, NULL, '2026-02-03T10:00:00.000Z', 65.0, 'synthetic-usage-model', 'join-c1-event-1'),
  (7, 'e5e5e5e5-0000-4000-8000-000000000005', 0, 'synthetic-agent-main', NULL, 'synthetic-model', 40, 8, 0, 0, 0, 0, 1.0, 350, 70, 4, 'user', NULL, 'low', 'stop', 0, NULL, '2026-02-04T10:00:00.000Z', 75.0, 'synthetic-usage-model', 'join-c2-event-1'),
  (8, 'f6f6f6f6-0000-4000-8000-000000000006', 0, 'synthetic-agent-main', NULL, 'synthetic-model', 20, 4, 0, 0, 0, 0, 1.0, 250, 50, 3, 'user', NULL, 'low', 'stop', 0, NULL, '2026-02-05T10:00:00.000Z', 55.0, 'synthetic-usage-model', 'join-c3-event-1');
