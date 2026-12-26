/**
 * Canonical SQLite `CREATE TABLE IF NOT EXISTS` DDL statements for module tables
 * shared between owning `modules/mod-*` packages and `packages/import-v3`.
 *
 * Keeping the single source of truth in `@goodvibes/contracts` (pure string constants,
 * zero extra dependencies) preserves spine layering while guaranteeing schema parity
 * between v3 imports and live module initialization.
 */

export const MOD_CALENDAR_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS mod_calendar_events (
  id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  start_iso TEXT NOT NULL,
  end_iso TEXT NOT NULL,
  location TEXT,
  notes TEXT,
  rrule TEXT,
  time_zone TEXT,
  exdates_json TEXT,
  rdates_json TEXT,
  recurrence_id TEXT,
  organizer TEXT,
  attendees_json TEXT,
  etag TEXT,
  remote_href TEXT,
  remote_uid TEXT,
  account_id TEXT,
  untrusted_external INTEGER DEFAULT 0,
  all_day INTEGER DEFAULT 0,
  cancelled INTEGER DEFAULT 0,
  series_uid TEXT,
  subscription_id TEXT
);
`;

export const MOD_KNOWLEDGE_NODES_DDL = `
CREATE TABLE IF NOT EXISTS mod_knowledge_nodes (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source_uri TEXT,
  written_by TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE(space, slug)
);
`;

export const MOD_KNOWLEDGE_EDGES_DDL = `
CREATE TABLE IF NOT EXISTS mod_knowledge_edges (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export const MOD_SCHEDULES_DDL = `
CREATE TABLE IF NOT EXISTS mod_schedules (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'cron',
  cron TEXT NOT NULL DEFAULT '',
  run_at INTEGER,
  interval_ms INTEGER,
  anchor_at INTEGER,
  timezone TEXT,
  overlap_policy TEXT NOT NULL DEFAULT 'skip',
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER,
  last_fired_utc_ms INTEGER,
  last_fired_slot_key TEXT,
  created_at INTEGER NOT NULL
);
`;

export const MOD_SKILLS_DDL = `
CREATE TABLE IF NOT EXISTS mod_skills (
  project TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  source_path TEXT,
  root_dir TEXT,
  source_tier TEXT,
  updated_at INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  review_state TEXT NOT NULL DEFAULT 'draft',
  triggers_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  requires_env_json TEXT NOT NULL DEFAULT '[]',
  requires_cmds_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (project, id)
);
`;

export const MOD_WATCHERS_DDL = `
CREATE TABLE IF NOT EXISTS mod_watchers (
  id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  path TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  glob_pattern TEXT,
  recursive INTEGER NOT NULL DEFAULT 1,
  debounce_ms INTEGER NOT NULL DEFAULT 100,
  state TEXT NOT NULL DEFAULT 'running',
  last_hash TEXT,
  last_event_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
`;

export const MOD_WORKFLOWS_DDL = `
CREATE TABLE IF NOT EXISTS mod_workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  max_concurrency INTEGER,
  steps_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const MOD_BOOKMARKS_DDL = `
CREATE TABLE IF NOT EXISTS mod_bookmarks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT,
  tags_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export const MOD_CHANNEL_PROFILES_DDL = `
CREATE TABLE IF NOT EXISTS mod_channel_profiles (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  target TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  project_id TEXT,
  listener_enabled INTEGER,
  allowed_sender_ids_json TEXT,
  quarantine_non_owner INTEGER NOT NULL DEFAULT 0,
  account_code TEXT,
  heard_json TEXT
);
`;

/** What has arrived and no session has yet. The updates of the service begin it when the channels module hasn't. */
export const MOD_CHANNEL_WAITING_MESSAGES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_channel_waiting_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT,
    message_json TEXT NOT NULL
  );
`;

export const MOD_MEMORIES_DDL = `
CREATE TABLE IF NOT EXISTS mod_memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  cls TEXT NOT NULL DEFAULT 'fact',
  confidence INTEGER NOT NULL DEFAULT 80,
  review_state TEXT NOT NULL DEFAULT 'fresh',
  stale_reason TEXT,
  provenance_json TEXT NOT NULL DEFAULT '[]',
  written_by TEXT,
  valid_from INTEGER,
  valid_until INTEGER,
  injected_count INTEGER NOT NULL DEFAULT 0,
  assessed_count INTEGER NOT NULL DEFAULT 0,
  referenced_count INTEGER NOT NULL DEFAULT 0,
  last_injected_at INTEGER,
  last_referenced_at INTEGER,
  revision TEXT NOT NULL DEFAULT '',
  origin_node_id TEXT,
  lamport_rev INTEGER NOT NULL DEFAULT 0
);
`;

export const MOD_OCCASIONS_DDL = `
CREATE TABLE IF NOT EXISTS mod_occasions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  month INTEGER NOT NULL,
  day INTEGER NOT NULL,
  year INTEGER,
  notes TEXT,
  action_kind TEXT NOT NULL DEFAULT 'remember-only',
  subject_attribution TEXT NOT NULL DEFAULT 'unattributed',
  recipient_name TEXT
);
`;

export const MOD_OWNER_PROFILE_DDL = `
CREATE TABLE IF NOT EXISTS mod_owner_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  display_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  timezone TEXT,
  aliases_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const MOD_TEMPLATES_DDL = `
CREATE TABLE IF NOT EXISTS mod_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  project_id TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope, project_id, name)
);
`;

export const SHARED_MODULE_TABLE_DDLS: Readonly<Record<string, string>> = Object.freeze({
  mod_calendar_events: MOD_CALENDAR_EVENTS_DDL,
  mod_knowledge_nodes: MOD_KNOWLEDGE_NODES_DDL,
  mod_knowledge_edges: MOD_KNOWLEDGE_EDGES_DDL,
  mod_schedules: MOD_SCHEDULES_DDL,
  mod_skills: MOD_SKILLS_DDL,
  mod_watchers: MOD_WATCHERS_DDL,
  mod_workflows: MOD_WORKFLOWS_DDL,
  mod_bookmarks: MOD_BOOKMARKS_DDL,
  mod_channel_profiles: MOD_CHANNEL_PROFILES_DDL,
  mod_channel_waiting_messages: MOD_CHANNEL_WAITING_MESSAGES_DDL,
  mod_memories: MOD_MEMORIES_DDL,
  mod_occasions: MOD_OCCASIONS_DDL,
  mod_owner_profile: MOD_OWNER_PROFILE_DDL,
  mod_templates: MOD_TEMPLATES_DDL,
});
