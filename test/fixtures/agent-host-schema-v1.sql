-- Synthetic fixture for `globalStorage/agent-host.db` (DR-12).
-- __schemaVersion: 1
-- __originStore: agent-host
-- All strings are synthetic placeholders; this file contains no real chat content
-- and is never a copy of live storage. Tests build a temp DB from this script.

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

INSERT INTO sessions (session_uri, provider, start_time, external, registration_source, modified_time) VALUES
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'copilotcli', 1731000000000, 0, 'synthetic', 1731000300000),
  ('agent://copilot/22222222-2222-4222-8222-222222222222', 'copilotcli', 1731001000000, 0, 'synthetic', 1731001300000),
  ('agent://claude/33333333-3333-4333-8333-333333333333', 'claude', 1731002000000, 0, 'synthetic', 1731002300000),
  ('agent://copilot/44444444-4444-4444-8444-444444444444', 'copilotcli', 1731003000000, 0, 'synthetic', 1731003300000);

INSERT INTO sessions_v2 (session_uri, provider, start_time, external, registration_source, session_generation, source_revision, payload_version, payload_hash, verified, payload, is_chat_backing, modified_time) VALUES
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'copilotcli', 1731000000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-1', 1, NULL, 1, 1731000300000),
  ('agent://copilot/22222222-2222-4222-8222-222222222222', 'copilotcli', 1731001000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-2', 1, NULL, 0, 1731001300000),
  ('agent://claude/33333333-3333-4333-8333-333333333333', 'claude', 1731002000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-3', 1, NULL, 0, 1731002300000),
  ('agent://copilot/44444444-4444-4444-8444-444444444444', 'copilotcli', 1731003000000, 0, 'synthetic', 'gen-1', 1, 1, 'hash-4', 1, NULL, 0, 1731003300000);

INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, storage_resource, parent_chat, provider_data, origin, is_read, archived, inherited_turn_id, working_directories, metadata, metadata_hash, ownership_revision, metadata_revision, tombstoned, origin_session_uri) VALUES
  ('chat://11111111/default', 'agent://copilot/11111111-1111-4111-8111-111111111111', 0, 'synthetic', NULL, NULL, 'synthetic', 1, 0, NULL, NULL, '{"data":{"summary":"Synthetic Agent Host Title","titleSource":"agent"},"metadataVersion":1}', NULL, 1, 1, 0, NULL),
  ('chat://11111111/child', 'agent://copilot/11111111-1111-4111-8111-111111111111', 1, 'synthetic', 'chat://11111111/default', NULL, 'synthetic', 1, 0, NULL, NULL, '{"data":{"summary":"Synthetic Tombstoned User Title","titleSource":"user"},"metadataVersion":1}', NULL, 1, 1, 1, NULL),
  ('ahp-chat://22222222/default', 'agent://copilot/22222222-2222-4222-8222-222222222222', 0, 'synthetic', NULL, NULL, 'synthetic', 1, 0, NULL, NULL, '{"data":"{\"summary\":\"Synthetic Non-Default User Title\",\"titleSource\":\"user\"}","metadataVersion":1}', NULL, 1, 1, 0, NULL),
  ('chat://claude/default', 'agent://claude/33333333-3333-4333-8333-333333333333', 0, 'synthetic', NULL, NULL, 'synthetic', 1, 0, NULL, NULL, '{malformed-json', NULL, 1, 1, 0, NULL);

INSERT INTO session_state_values (session_uri, key, value, revision) VALUES
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'copilot.project.uri', 'file:///C:/work/synthetic-project', 1),
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'copilot.project.resolved', 'C:/work/synthetic-project', 1),
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'copilot.project.displayName', 'synthetic-project', 1),
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'isArchived', 'false', 1),
  ('agent://claude/33333333-3333-4333-8333-333333333333', 'copilot.project.resolved', 'C:/work/synthetic-claude-project', 1),
  ('agent://claude/33333333-3333-4333-8333-333333333333', 'copilot.project.displayName', 'synthetic-claude-project', 1),
  ('agent://copilot/44444444-4444-4444-8444-444444444444', 'copilot.project.resolved', 'true', 1),
  ('agent://copilot/44444444-4444-4444-8444-444444444444', 'copilot.project.uri', 'file:///C:/work/synthetic-fallback-project', 1);

INSERT INTO session_folder_state (session_uri, folder_key, kind, value, storage_resource, revision) VALUES
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'root', 'git', '{"branchName":"synthetic-branch","baseBranchName":"main"}', 'synthetic', 1),
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'root', 'baseBranch', 'main', 'synthetic', 1),
  ('agent://copilot/22222222-2222-4222-8222-222222222222', 'empty', 'git', '{"branchName":"synthetic-branch-2","baseBranchName":"trunk"}', 'synthetic', 1);

INSERT INTO session_chat_state (session_uri, chat_uri, is_default, storage_resource, title, title_source, is_read, working_directories, launch_working_directories, changes_summary, revision) VALUES
  ('agent://copilot/11111111-1111-4111-8111-111111111111', 'chat://11111111/default', 1, 'synthetic', NULL, NULL, 1, NULL, '["C:/work/synthetic-project"]', NULL, 1),
  ('agent://copilot/22222222-2222-4222-8222-222222222222', 'chat://22222222/default', 1, 'synthetic', NULL, NULL, 1, '["C:/work/synthetic-working-dir"]', NULL, NULL, 1);
