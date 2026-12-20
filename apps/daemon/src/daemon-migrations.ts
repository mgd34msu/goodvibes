import type { Database } from 'bun:sqlite';
import type { EventSink, SchemaMigrationResult, SchemaMigrationSpec } from '@goodvibes/kernel';

export const DAEMON_MIGRATIONS_NAMESPACE = 'daemon';

export const MCP_SERVERS_DDL = `
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  transport TEXT NOT NULL,
  command_json TEXT,
  url TEXT,
  cwd TEXT NOT NULL,
  use_bubblewrap INTEGER NOT NULL DEFAULT 1,
  boundary TEXT,
  isolate_network INTEGER NOT NULL DEFAULT 0,
  expected_digest TEXT,
  explicit_tools_pin INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export const DAEMON_PHONE_COMMANDS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_phone_commands (
  command_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  command TEXT NOT NULL,
  args_json TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daemon_phone_commands_device_status
  ON daemon_phone_commands (device_id, status, issued_at_ms);
CREATE INDEX IF NOT EXISTS idx_daemon_phone_commands_expires
  ON daemon_phone_commands (status, expires_at_ms);
`;

export const DAEMON_SESSION_PROVENANCE_DDL = `
CREATE TABLE IF NOT EXISTS daemon_session_provenance (
  session_id TEXT PRIMARY KEY,
  is_trigger_origin INTEGER NOT NULL DEFAULT 0,
  is_delegated_child INTEGER NOT NULL DEFAULT 0,
  delegation_depth INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export const DAEMON_TURN_PIPELINE_DDL = `
CREATE TABLE IF NOT EXISTS daemon_peer_sessions (
  session_id TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS daemon_workflow_run_sessions (
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_daemon_workflow_run_sessions_run
  ON daemon_workflow_run_sessions (run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_daemon_workflow_run_sessions_session
  ON daemon_workflow_run_sessions (session_id, created_at DESC);
CREATE TABLE IF NOT EXISTS daemon_workflow_run_taint (
  run_id TEXT PRIMARY KEY,
  exposed INTEGER NOT NULL DEFAULT 0,
  peer_exposed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

export const CHANNEL_SESSION_BINDINGS_DDL = `
CREATE TABLE IF NOT EXISTS channel_session_bindings (
  channel_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_session_bindings_session
  ON channel_session_bindings (session_id);
`;

export const DAEMON_ROOMS_V2_DDL = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  session_id TEXT,
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  guest_access_role TEXT,
  permission_ceiling TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rooms_project_updated
  ON rooms (project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rooms_session
  ON rooms (session_id);
CREATE TABLE IF NOT EXISTS room_participants (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  driver_id TEXT,
  session_id TEXT,
  joined_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (room_id, principal_id)
);
CREATE INDEX IF NOT EXISTS idx_room_participants_room
  ON room_participants (room_id, joined_at ASC);
CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_kind TEXT NOT NULL,
  sender_display_name TEXT NOT NULL,
  content TEXT NOT NULL,
  mentions_json TEXT,
  reply_to_message_id TEXT,
  attachments_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_messages_room_created
  ON room_messages (room_id, created_at ASC);
`;

export function ensureMcpServersSchema(db: Database): void {
  db.exec(MCP_SERVERS_DDL);
  const mcpCols = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(mcp_servers)').all().map((c) => c.name),
  );
  if (!mcpCols.has('boundary')) db.exec('ALTER TABLE mcp_servers ADD COLUMN boundary TEXT');
  if (!mcpCols.has('isolate_network')) db.exec('ALTER TABLE mcp_servers ADD COLUMN isolate_network INTEGER NOT NULL DEFAULT 0');
  if (!mcpCols.has('explicit_tools_pin')) db.exec('ALTER TABLE mcp_servers ADD COLUMN explicit_tools_pin INTEGER NOT NULL DEFAULT 0');
}

export function ensurePhoneCommandsSchema(db: Database): void {
  db.exec(DAEMON_PHONE_COMMANDS_DDL);
}

export function ensureSessionProvenanceSchema(db: Database): void {
  db.exec(DAEMON_SESSION_PROVENANCE_DDL);
}

export function ensureTurnPipelineSchema(db: Database): void {
  db.exec(DAEMON_TURN_PIPELINE_DDL);
}

export function ensureChannelSessionBindingsSchema(db: Database): void {
  db.exec(CHANNEL_SESSION_BINDINGS_DDL);
}

export function ensureRoomsSchema(db: Database): void {
  db.exec(DAEMON_ROOMS_V2_DDL);
}

const DAEMON_BASELINE_V1_CHECKSUM_SOURCE = [
  MCP_SERVERS_DDL,
  DAEMON_PHONE_COMMANDS_DDL,
  DAEMON_SESSION_PROVENANCE_DDL,
  DAEMON_TURN_PIPELINE_DDL,
  CHANNEL_SESSION_BINDINGS_DDL,
].join('\n');

export const DAEMON_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'daemon_baseline_v1',
    checksumSource: DAEMON_BASELINE_V1_CHECKSUM_SOURCE,
    up(db) {
      ensureMcpServersSchema(db);
      ensurePhoneCommandsSchema(db);
      ensureSessionProvenanceSchema(db);
      ensureTurnPipelineSchema(db);
      ensureChannelSessionBindingsSchema(db);
    },
  },
  {
    version: 2,
    name: 'daemon_rooms_v2',
    checksumSource: DAEMON_ROOMS_V2_DDL,
    up(db) {
      ensureRoomsSchema(db);
    },
  },
];

export function runDaemonMigrations(sink: EventSink): SchemaMigrationResult {
  return sink.runMigrations(DAEMON_MIGRATIONS_NAMESPACE, DAEMON_MIGRATIONS, {
    allowBaselineChecksumAdoption: true,
  });
}
