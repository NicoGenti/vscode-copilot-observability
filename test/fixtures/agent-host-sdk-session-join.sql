-- Synthetic fixture for `globalStorage/agent-host.db` (DR-12).
-- __schemaVersion: 1
-- __originStore: agent-host
-- Card 014 Phase 1 join cases. Synthetic uuids and structural columns only: no
-- chat content, no real storage copy. Tests build a temp DB from this script.
--
--   Fixture A  split ids: session <A>, default chat sdkSessionId <SDK_A>
--   Fixture B  coincident ids: session <B>, default chat sdkSessionId <B>
--   Fixture C  fallback: session <C1> missing provider_data,
--              session <C2> malformed JSON, session <C3> JSON without the field

CREATE TABLE sessions (
  session_uri TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  start_time INTEGER,
  external INTEGER,
  registration_source TEXT,
  modified_time INTEGER
);

CREATE TABLE sessions_v2 (
  session_uri TEXT PRIMARY KEY,
  provider TEXT,
  start_time INTEGER,
  external INTEGER,
  registration_source TEXT,
  session_generation TEXT,
  source_revision INTEGER,
  payload_version INTEGER,
  payload_hash TEXT,
  verified INTEGER,
  payload TEXT,
  is_chat_backing INTEGER,
  modified_time INTEGER
);

CREATE TABLE chats_v2 (
  chat_uri TEXT PRIMARY KEY,
  owner_session_uri TEXT,
  chat_order INTEGER,
  storage_resource TEXT,
  parent_chat TEXT,
  provider_data TEXT,
  origin TEXT,
  is_read INTEGER,
  archived INTEGER,
  inherited_turn_id TEXT,
  working_directories TEXT,
  metadata TEXT,
  metadata_hash TEXT,
  ownership_revision INTEGER,
  metadata_revision INTEGER,
  tombstoned INTEGER,
  origin_session_uri TEXT
);

CREATE TABLE session_state_values (
  session_uri TEXT,
  key TEXT,
  value TEXT,
  revision INTEGER
);

CREATE TABLE session_folder_state (
  session_uri TEXT,
  folder_key TEXT,
  kind TEXT,
  value TEXT,
  storage_resource TEXT,
  revision INTEGER
);

CREATE TABLE session_chat_state (
  session_uri TEXT,
  chat_uri TEXT,
  is_default INTEGER,
  storage_resource TEXT,
  title TEXT,
  title_source TEXT,
  is_read INTEGER,
  working_directories TEXT,
  launch_working_directories TEXT,
  changes_summary TEXT,
  revision INTEGER
);

INSERT INTO sessions_v2 (session_uri, provider, start_time, external, registration_source, session_generation, source_revision, payload_version, payload_hash, verified, payload, is_chat_backing, modified_time) VALUES
  ('copilotcli:/a1a1a1a1-0000-4000-8000-000000000001', 'copilotcli', 1732000000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-a', 1, NULL, 1, 1732000300000),
  ('copilotcli:/c3c3c3c3-0000-4000-8000-000000000003', 'copilotcli', 1732001000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-b', 1, NULL, 1, 1732001300000),
  ('copilotcli:/d4d4d4d4-0000-4000-8000-000000000004', 'copilotcli', 1732002000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-c1', 1, NULL, 1, 1732002300000),
  ('copilotcli:/e5e5e5e5-0000-4000-8000-000000000005', 'copilotcli', 1732003000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-c2', 1, NULL, 1, 1732003300000),
  ('copilotcli:/f6f6f6f6-0000-4000-8000-000000000006', 'copilotcli', 1732004000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-c3', 1, NULL, 1, 1732004300000);

INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, storage_resource, parent_chat, provider_data, origin, is_read, archived, inherited_turn_id, working_directories, metadata, metadata_hash, ownership_revision, metadata_revision, tombstoned, origin_session_uri) VALUES
  ('chat://aaaa/default', 'copilotcli:/a1a1a1a1-0000-4000-8000-000000000001', 0, 'synthetic', NULL, '{"sdkSessionId":"b2b2b2b2-0000-4000-8000-000000000002"}', 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://aaaa/sub-1', 'copilotcli:/a1a1a1a1-0000-4000-8000-000000000001', 1, 'synthetic', 'chat://aaaa/default', NULL, 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://aaaa/sub-2', 'copilotcli:/a1a1a1a1-0000-4000-8000-000000000001', 2, 'synthetic', 'chat://aaaa/default', NULL, 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://cccc/default', 'copilotcli:/c3c3c3c3-0000-4000-8000-000000000003', 0, 'synthetic', NULL, '{"sdkSessionId":"c3c3c3c3-0000-4000-8000-000000000003"}', 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://dddd/default', 'copilotcli:/d4d4d4d4-0000-4000-8000-000000000004', 0, 'synthetic', NULL, NULL, 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://eeee/default', 'copilotcli:/e5e5e5e5-0000-4000-8000-000000000005', 0, 'synthetic', NULL, '{not-json', 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL),
  ('chat://ffff/default', 'copilotcli:/f6f6f6f6-0000-4000-8000-000000000006', 0, 'synthetic', NULL, '{}', 'synthetic', 1, 0, NULL, NULL, NULL, NULL, 1, 1, 0, NULL);
