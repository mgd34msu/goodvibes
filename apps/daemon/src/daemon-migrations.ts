import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { acpSelection, DRIVER_IDS, HOME_FIELD, modelSettingKey, type DriverId } from '@goodvibes/contracts';
import { assertDriverModelCompatible, inferProviderFamily } from '@goodvibes/driver-core';
import { runStatements, type EventSink, type SchemaMigrationResult, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { namedAccountFolders, PROGRAMS_WITH_NAMED_ACCOUNT } from './legacy-named-accounts.ts';
import type { StoredAccount } from './program-accounts.ts';
import { valueInItsKind } from './setting-names.ts';
import { takeOverUnanswered } from './legacy-pending-messages.ts';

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

const DAEMON_LENT_DEVICES_DDL = `
CREATE TABLE IF NOT EXISTS daemon_lent_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_paired INTEGER NOT NULL,
  never_json TEXT NOT NULL,
  lent_at_ms INTEGER NOT NULL
);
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

/** One row for each outside program a session has used: `program` is the driver, for ACP with the agent. */
export const DAEMON_DRIVER_CONVERSATIONS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_driver_conversations (
  session_id TEXT NOT NULL,
  program TEXT NOT NULL,
  conversation_json TEXT NOT NULL,
  last_message_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, program)
);
`;

/** What the user set for the accounts of the outside programs, without the secrets. `acp_agent_id` is empty for all but ACP agents. */
export const DAEMON_PROGRAM_ACCOUNTS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_program_accounts (
  driver_id TEXT NOT NULL,
  acp_agent_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (driver_id, acp_agent_id, account_id)
);
`;

/**
 * Each outside program has one account from now on: the one it had first, named `default` until then. What
 * is left to do for its others is done after the start, from `daemon_former_accounts`. A conversation from
 * before there were places is only known to be with another account by the account it names.
 */
const DAEMON_ONE_ACCOUNT_EACH_SQL = `
CREATE TABLE daemon_former_accounts (
  driver_id TEXT NOT NULL,
  acp_agent_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_json TEXT NOT NULL,
  PRIMARY KEY (driver_id, acp_agent_id, account_id)
);
INSERT INTO daemon_former_accounts (driver_id, acp_agent_id, account_id, account_json)
SELECT driver_id, acp_agent_id, account_id, account_json FROM daemon_program_accounts WHERE account_id <> 'default';
CREATE TABLE daemon_one_account_each (
  driver_id TEXT NOT NULL,
  acp_agent_id TEXT NOT NULL,
  account_json TEXT NOT NULL,
  PRIMARY KEY (driver_id, acp_agent_id)
);
INSERT INTO daemon_one_account_each (driver_id, acp_agent_id, account_json)
SELECT driver_id, acp_agent_id, CASE WHEN json_valid(account_json) THEN json_remove(account_json, '$.color') ELSE account_json END
FROM daemon_program_accounts WHERE account_id = 'default';
DROP TABLE daemon_program_accounts;
ALTER TABLE daemon_one_account_each RENAME TO daemon_program_accounts;
DELETE FROM settings WHERE key GLOB 'drivers.*.account';
DELETE FROM settings WHERE key IN (
  SELECT 'drivers.' || CASE WHEN acp_agent_id = '' THEN driver_id ELSE driver_id || ':' || acp_agent_id END || kind.column1 || account_id
  FROM daemon_former_accounts, (VALUES ('.model.'), ('.options.')) AS kind
);
UPDATE OR REPLACE settings SET key = substr(key, 1, length(key) - length('.default')) WHERE key GLOB 'drivers.*.options.default';
DELETE FROM daemon_driver_conversations
WHERE json_valid(conversation_json)
  AND json_extract(conversation_json, '$.profileId') IS NOT NULL AND json_extract(conversation_json, '$.place') IS NULL;
`;

/** What the setting holds; nothing when it isn't there or can't be read. */
export function settingValue(db: Database, key: string): unknown {
  const row = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
  try {
    return row ? JSON.parse(row.value_json) : undefined;
  } catch {
    return undefined;
  }
}

function keepSettingsInTheirKind(db: Database): void {
  const change = db.query('UPDATE settings SET value_json = ? WHERE key = ?');
  for (const { key } of db.query<{ key: string }, []>('SELECT key FROM settings').all()) {
    const stored = settingValue(db, key);
    if (stored === undefined) continue;
    const value = JSON.stringify(valueInItsKind(key, stored));
    if (value !== JSON.stringify(stored)) change.run(value, key);
  }
}

type ServerOfAccount = { readonly driverId?: unknown; readonly profileId?: unknown };

/** What the user wanted of an MCP server in a program's own settings was kept for each account. */
function changeServersOfAccounts(db: Database, change: (server: ServerOfAccount) => readonly ServerOfAccount[]): void {
  const servers = settingValue(db, 'drivers.mcpServers');
  if (!Array.isArray(servers)) return;
  const changed = servers.flatMap((server: unknown) => (server && typeof server === 'object' ? change(server) : []));
  db.query("UPDATE settings SET value_json = ? WHERE key = 'drivers.mcpServers'").run(JSON.stringify(changed));
}

/** What 4.4 called an account the user added. */
const ADDED_ACCOUNT_RE = /^a[0-9a-f]{10}$/;

/** The accounts of 4.4, without those that can't be read. */
function accountsOf44(db: Database): readonly { readonly program: string; readonly id: string; readonly rowid: number; readonly stored: StoredAccount }[] {
  return db
    .query<{ rowid: number; program: string; id: string; account_json: string }, []>(
      "SELECT rowid, driver_id || ' ' || acp_agent_id AS program, account_id AS id, account_json FROM daemon_program_accounts",
    )
    .all()
    .flatMap(({ account_json, ...row }) => {
      try {
        const stored = JSON.parse(account_json) as StoredAccount | null;
        return stored ? [{ ...row, stored }] : [];
      } catch {
        return [];
      }
    });
}

/** Whether there is more to it than its name, and where it was turned off. */
function hasOwnSettings({ fields = {}, variables = [], storedFields = {}, models = {} }: StoredAccount): boolean {
  return [fields, variables, storedFields, models].some((part) => Object.keys(part).length > 0);
}

/**
 * Up to 4.3 a setting could name the one account of a program, and 4.4 made an account of that name of it. Where
 * it is still the one in use, and nothing was set for the other but where it is off, it is the one that stays. In a
 * database of 4.4.
 */
export function namedAccountOf(
  db: Database,
  driverId: (typeof PROGRAMS_WITH_NAMED_ACCOUNT)[number],
): { readonly id: string; readonly rowid: number; readonly stored: StoredAccount } | undefined {
  const id = settingValue(db, `drivers.${driverId}.account`);
  if (typeof id !== 'string' || id === 'default' || ADDED_ACCOUNT_RE.test(id)) return undefined;
  const accounts = accountsOf44(db).filter(({ program }) => program === `${driverId} `);
  const named = accounts.find((account) => account.id === id);
  const first = accounts.find((account) => account.id === 'default');
  if (!named || (first && hasOwnSettings(first.stored)) || (named.stored.isOff && !first?.stored.isOff)) return undefined;
  return named;
}

function keepNamedAccounts(db: Database): void {
  for (const driverId of PROGRAMS_WITH_NAMED_ACCOUNT) {
    const named = namedAccountOf(db, driverId);
    if (!named) continue;
    const { id, rowid, stored } = named;
    // Also one that can't be read.
    db.query("DELETE FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = '' AND account_id = 'default'").run(driverId);
    db.query("UPDATE daemon_program_accounts SET account_id = 'default', account_json = ? WHERE rowid = ?")
      .run(JSON.stringify({ ...stored, profile: id } satisfies StoredAccount), rowid);
    const rename = db.query('UPDATE OR REPLACE settings SET key = ? WHERE key = ?');
    rename.run(`drivers.${driverId}.model`, `drivers.${driverId}.model.${id}`);
    rename.run(`drivers.${driverId}.options.default`, `drivers.${driverId}.options.${id}`);
    changeServersOfAccounts(db, (server) => {
      if (server.driverId !== driverId) return [server];
      const { profileId, ...rest } = server;
      return profileId === id ? [rest] : [];
    });
  }
}

/** A program was off, or off in a project, only where all of its accounts were. */
function whereProgramsWereOff(db: Database): ReadonlyMap<string, Pick<StoredAccount, 'isOff' | 'projects'>> {
  const accounts = accountsOf44(db);
  return new Map([...new Set(accounts.map(({ program }) => program))].map((program) => {
    const own = accounts.filter((account) => account.program === program);
    // The first account was there without a row too, and then on everywhere.
    const all: readonly StoredAccount[] = [...own.map(({ stored }) => stored), ...(own.some(({ id }) => id === 'default') ? [] : [{}])];
    const on = all.filter(({ isOff }) => !isOff);
    const [first, ...others] = on.length > 0 ? on : all;
    const projects = Object.keys(first?.projects ?? {}).filter((id) => [first, ...others].every((account) => account?.projects?.[id] === false));
    return [program, {
      ...(on.length === 0 ? { isOff: true } : {}),
      ...(projects.length > 0 ? { projects: Object.fromEntries(projects.map((id) => [id, false])) } : {}),
    }];
  }));
}

function turnOffWhereProgramsWereOff(db: Database, off: ReturnType<typeof whereProgramsWereOff>): void {
  for (const { program, id, rowid, stored: { isOff: _isOff, projects: _projects, ...others } } of accountsOf44(db)) {
    if (id !== 'default') continue;
    db.query('UPDATE daemon_program_accounts SET account_json = ? WHERE rowid = ?')
      .run(JSON.stringify({ ...others, ...off.get(program) } satisfies StoredAccount), rowid);
  }
}

/**
 * That account goes on in its folder: Claude Code is given the folder itself, Antigravity the name. It stays one of the
 * former accounts until the version before can't come back any more, which looks for its secrets under the name.
 */
function goOnWithNamedAccounts(db: Database): void {
  const dataDir = db.filename === ':memory:' ? undefined : dirname(db.filename);
  const all = settingValue(db, 'drivers.profiles');
  for (const driverId of PROGRAMS_WITH_NAMED_ACCOUNT) {
    const folderOf = (id: string): string | undefined =>
      dataDir === undefined ? undefined : namedAccountFolders(driverId, dataDir, id).find((folder) => existsSync(folder));
    const named = settingValue(db, `drivers.${driverId}.profileId`)
      ?? (all && typeof all === 'object' ? (all as Readonly<Record<string, unknown>>)[driverId] : undefined);
    const asked = typeof named === 'string' ? named.trim() : '';
    if (asked && asked !== 'default' && folderOf(asked)) {
      db.query("INSERT OR IGNORE INTO daemon_program_accounts (driver_id, acp_agent_id, account_json) VALUES (?, '', ?)")
        .run(driverId, JSON.stringify({ profile: asked } satisfies StoredAccount));
    }
    db.query('DELETE FROM settings WHERE key = ?').run(`drivers.${driverId}.profileId`);

    const row = db
      .query<{ account_json: string }, [string]>("SELECT account_json FROM daemon_program_accounts WHERE driver_id = ? AND acp_agent_id = ''")
      .get(driverId);
    let stored: StoredAccount = {};
    try {
      if (row) stored = (JSON.parse(row.account_json) as StoredAccount | null) ?? {};
    } catch {
      // Said where the accounts are read.
    }
    const { profile, ...others } = stored;
    if (!row || profile === undefined) continue;
    db.query("INSERT OR REPLACE INTO daemon_former_accounts (driver_id, acp_agent_id, account_id, account_json) VALUES (?, '', ?, ?)")
      .run(driverId, profile, row.account_json);
    if (driverId === 'antigravity') continue;
    const folder = others.fields?.[HOME_FIELD]?.trim() ? undefined : folderOf(profile);
    const next: StoredAccount = { ...others, ...(folder ? { fields: { ...others.fields, [HOME_FIELD]: folder } } : {}) };
    db.query("UPDATE daemon_program_accounts SET account_json = ? WHERE driver_id = ? AND acp_agent_id = ''").run(JSON.stringify(next), driverId);
  }
  db.query("DELETE FROM settings WHERE key = 'drivers.profiles'").run();
}

/** The chat each reply is said in, by the message it replies to. An empty `message_id` stands for what the agent says later by itself. */
const DAEMON_CHANNEL_REPLIES_DDL = `
CREATE TABLE IF NOT EXISTS daemon_channel_replies (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  PRIMARY KEY (session_id, message_id)
);
`;

/**
 * Several chats can write into one reply, and all of them hear how it goes on. `said` is the beginning of the message being
 * written that the chat has already.
 */
const DAEMON_CHANNEL_REPLIES_OF_SEVERAL_DDL = `
CREATE TABLE IF NOT EXISTS daemon_channel_replies_of_several (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  said TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session_id, message_id, channel_id)
);
INSERT INTO daemon_channel_replies_of_several (session_id, message_id, channel_id, sender)
  SELECT session_id, message_id, channel_id, sender FROM daemon_channel_replies;
DROP TABLE daemon_channel_replies;
ALTER TABLE daemon_channel_replies_of_several RENAME TO daemon_channel_replies;
`;

/** Until then only the messages themselves said which chat they came from: the last one of a session, and those that wait. */
function findChatsOfSessions(db: Database): void {
  const lastOf = db.query<{ id: string; content: string; isAnswered: number }, [string]>(`
    SELECT id, content, EXISTS (
      SELECT 1 FROM messages reply
      WHERE reply.session_id = asked.session_id AND reply.turn_id = asked.turn_id AND reply.role = 'assistant' AND reply.delivery_state = 'sent'
    ) AS isAnswered
    FROM messages asked WHERE session_id = ? AND role = 'user' AND own_turn_json IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1
  `);
  const waitingOf = db.query<{ id: string; content: string }, [string]>('SELECT id, content FROM queued_messages WHERE session_id = ?');
  const store = db.query('INSERT OR IGNORE INTO daemon_channel_replies (session_id, message_id, channel_id, sender) VALUES (?, ?, ?, ?)');
  const bindings = db.query<{ channel_id: string; session_id: string }, []>('SELECT channel_id, session_id FROM channel_session_bindings').all();
  for (const { channel_id: channelId, session_id: sessionId } of bindings) {
    const start = `[Channel ${channelId} from `;
    const last = lastOf.get(sessionId);
    for (const message of [...(last ? [last] : []), ...waitingOf.all(sessionId)]) {
      const end = message.content.startsWith(start) ? message.content.indexOf(']: ') : -1;
      if (end < 0) continue;
      const sender = message.content.slice(start.length, end);
      if (message !== last || !last.isAnswered) store.run(sessionId, message.id, channelId, sender);
      if (message === last) store.run(sessionId, '', channelId, sender);
    }
  }
}

/** What is still to be sent to a chat, the oldest first. A long text loses each part that has been sent. */
const DAEMON_CHANNEL_TEXTS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_channel_texts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  text TEXT NOT NULL
);
`;

/**
 * What was said last in the chats that several machines have, here and on the others. `node_id` is where it was said,
 * empty when it was read from the chat service, and `is_here` whether a session here has it. Later came `is_summed_up`: it
 * has left its chat for a summary that stands for it there.
 */
const DAEMON_SHARED_CHATS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_shared_chats (
  id TEXT PRIMARY KEY,
  place TEXT NOT NULL,
  sender TEXT NOT NULL,
  node_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  read_from TEXT NOT NULL,
  is_here INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daemon_shared_chats_place ON daemon_shared_chats (place, sender, at);
`;

/** Every conversation of an outside program that a session has gone on in. One belongs to one session only. */
const DAEMON_PROGRAM_CONVERSATIONS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_program_conversations (
  program TEXT NOT NULL,
  native_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (program, native_id)
);
CREATE INDEX IF NOT EXISTS idx_daemon_program_conversations_session ON daemon_program_conversations (session_id);
`;

/** Calls that go on after their reply and have a row in a copy too: `owner_id` is the session whose program goes on with them. */
const DAEMON_COPIED_CALLS_DDL = `
CREATE TABLE IF NOT EXISTS daemon_copied_calls (
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  native_id TEXT,
  owner_id TEXT NOT NULL,
  program TEXT NOT NULL,
  conversation_id TEXT,
  place TEXT,
  cwd TEXT NOT NULL,
  is_non_owner INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id, call_id)
);
CREATE INDEX IF NOT EXISTS idx_daemon_copied_calls_owner ON daemon_copied_calls (owner_id, call_id);
`;

/** The files of the assistant as they were on this disk when they were last looked at, to tell what was changed here from what another machine has. */
const DAEMON_ASSISTANT_FILES_DDL = `
CREATE TABLE IF NOT EXISTS daemon_assistant_files (
  name TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mode INTEGER NOT NULL,
  changed_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daemon_assistant_files_hash ON daemon_assistant_files (hash);
`;

/** What the user has written here for the assistant on another machine, until the chat has it on this one too. */
const DAEMON_PASSED_MESSAGES_DDL = `
CREATE TABLE IF NOT EXISTS daemon_passed_messages (
  id TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  params_json TEXT NOT NULL,
  caller_json TEXT
);
`;

/** The messages that are gone from a chat several machines have, with each machine that has not been told. */
const DAEMON_TAKEN_OUT_MESSAGES_DDL = `
CREATE TABLE IF NOT EXISTS daemon_taken_out_messages (
  id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  PRIMARY KEY (id, node_id)
);
`;

/**
 * What agents of this machine have worked on elsewhere, and their replies that are shown here, each with its turn there.
 * A copy of a chat has other messages, and the same turns.
 */
const DAEMON_AGENTS_ELSEWHERE_DDL = `
CREATE TABLE IF NOT EXISTS daemon_agents_elsewhere (
  job_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  about_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daemon_agents_elsewhere_session ON daemon_agents_elsewhere (session_id);
CREATE TABLE IF NOT EXISTS daemon_replies_elsewhere (
  job_id TEXT NOT NULL,
  reply INTEGER NOT NULL,
  turn_id TEXT NOT NULL,
  PRIMARY KEY (job_id, reply)
);
CREATE INDEX IF NOT EXISTS idx_daemon_replies_elsewhere_turn ON daemon_replies_elsewhere (turn_id);
`;

const KNOWN_PROGRAM_CONVERSATIONS_SQL = `
INSERT OR IGNORE INTO daemon_program_conversations (program, native_id, session_id)
SELECT program, json_extract(conversation_json, '$.resume.sessionId'), session_id
FROM daemon_driver_conversations
WHERE json_type(conversation_json, '$.resume.sessionId') = 'text'
ORDER BY updated_at DESC;
`;

export function ensureMcpServersSchema(db: Database): void {
  db.exec(MCP_SERVERS_DDL);
  const mcpCols = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(mcp_servers)').all().map((c) => c.name),
  );
  if (!mcpCols.has('boundary')) db.exec('ALTER TABLE mcp_servers ADD COLUMN boundary TEXT');
  if (!mcpCols.has('isolate_network')) db.exec('ALTER TABLE mcp_servers ADD COLUMN isolate_network INTEGER NOT NULL DEFAULT 0');
  if (!mcpCols.has('explicit_tools_pin')) db.exec('ALTER TABLE mcp_servers ADD COLUMN explicit_tools_pin INTEGER NOT NULL DEFAULT 0');
  if (!mcpCols.has('project')) db.transaction(() => giveMcpServersTheirProject(db))();
  // The header the user gave the key in, and the variables that are no secret; without them the names decide, and all are secret.
  if (!mcpCols.has('key_header')) db.exec('ALTER TABLE mcp_servers ADD COLUMN key_header TEXT');
  if (!mcpCols.has('shown_variables_json')) db.exec('ALTER TABLE mcp_servers ADD COLUMN shown_variables_json TEXT');
}

/** The folder a server was saved with; GoodVibes 4.3.0 and older saved a temporary one when the user had named none. */
export function savedMcpFolder(cwd: string | undefined): string | undefined {
  return cwd && !/^goodvibes-mcp-\d+(-\w{6})?$/.test(basename(cwd)) ? cwd : undefined;
}

/**
 * Servers were offered in every project, also those the terminal showed as a project's: it kept that word
 * in a setting of its own. One that runs in the folder of a project belongs to it, unless it was meant for all.
 */
function giveMcpServersTheirProject(db: Database): void {
  db.exec("ALTER TABLE mcp_servers ADD COLUMN project TEXT NOT NULL DEFAULT ''");
  const servers = db.query<{ id: string; cwd: string }, []>('SELECT id, cwd FROM mcp_servers').all();
  if (servers.length === 0) return;
  const saved = db.query<{ value_json: string }, []>("SELECT value_json FROM settings WHERE key = 'mcp.serverScopes'").get();
  let scopes: Readonly<Record<string, unknown>> = {};
  try {
    const value: unknown = saved ? JSON.parse(saved.value_json) : undefined;
    if (value && typeof value === 'object') scopes = value as Record<string, unknown>;
  } catch {
    // Not readable: the folders decide.
  }
  const projects = new Set(db.query<{ path: string }, []>('SELECT path FROM projects').all().map((project) => project.path));
  for (const server of servers) {
    const folder = savedMcpFolder(server.cwd);
    if (folder && projects.has(folder) && scopes[server.id] !== 'global') {
      db.query('UPDATE mcp_servers SET project = ? WHERE id = ?').run(folder, server.id);
    }
  }
  db.query("DELETE FROM settings WHERE key = 'mcp.serverScopes'").run();
}

export function ensurePhoneCommandsSchema(db: Database): void {
  runStatements(db, DAEMON_PHONE_COMMANDS_DDL);
  runStatements(db, DAEMON_LENT_DEVICES_DDL);
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(daemon_phone_commands)').all();
  if (!columns.some(({ name }) => name === 'session_id')) db.exec('ALTER TABLE daemon_phone_commands ADD COLUMN session_id TEXT');
}

export function ensureSessionProvenanceSchema(db: Database): void {
  db.exec(DAEMON_SESSION_PROVENANCE_DDL);
}

export function ensureTurnPipelineSchema(db: Database): void {
  runStatements(db, DAEMON_TURN_PIPELINE_DDL);
}

export function ensureChannelSessionBindingsSchema(db: Database): void {
  runStatements(db, CHANNEL_SESSION_BINDINGS_DDL);
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(channel_session_bindings)').all();
  if (!columns.some(({ name }) => name === 'sender_key')) db.exec('ALTER TABLE channel_session_bindings ADD COLUMN sender_key TEXT');
}

export function ensureRoomsSchema(db: Database): void {
  runStatements(db, DAEMON_ROOMS_V2_DDL);
}

/**
 * Outside programs ran on `model.default` until each kept a model of its own. The ones that could run
 * it start with it, and so do their conversations that had none.
 */
function giveProgramsTheirModel(db: Database): void {
  const setting = (key: string): string | undefined => {
    const row = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    try {
      const value: unknown = row ? JSON.parse(row.value_json) : undefined;
      return typeof value === 'string' ? value.trim() : undefined;
    } catch {
      return undefined;
    }
  };
  const model = setting('model.default');
  if (!model || model.toLowerCase() === 'auto') return;
  const isAcpModel = acpSelection(model).acpAgentId !== undefined;
  const ranIt = (driverId: DriverId): boolean => {
    if (driverId === 'acp') return isAcpModel;
    if (driverId === 'opencode') return !isAcpModel && setting('drivers.default') === 'opencode';
    // It got only Google's models then, and offers others now.
    if (driverId === 'antigravity') return inferProviderFamily(model) === 'google';
    try {
      assertDriverModelCompatible(driverId, model);
      return true;
    } catch {
      return false;
    }
  };
  for (const driverId of DRIVER_IDS) {
    if (driverId === 'native' || !ranIt(driverId)) continue;
    db.query('INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(modelSettingKey(driverId), JSON.stringify(model), Date.now());
    db.query('UPDATE sessions SET model = ? WHERE driver_id = ? AND model IS NULL').run(model, driverId);
  }
}

/** How a sign-in, a machine link or an arrival from another machine of the user was named. */
const OWN_SIGN_IN_RE =
  /^(?:(?:owner|peer)$|(?:device|guest|user|companion|handoff-v2|peer-handoff|device-handoff|handoff):|dev_|peer_)/;

/** What the user wrote from one of their own sign-ins, as it was recorded among outside text. */
const OWN_WORDS_ORIGIN_RE =
  /^(?:principal:|handoff-v2:|(?:peer-|device-)?handoff:|(?:memory|knowledge):device:|room:[^:]+:(?:owner$|(?:device|guest|user):))/;

/**
 * True for an exposure entry that names one of the user's own sign-ins or machines instead of
 * something the session read. Entries that moved along with a session keep their first origin.
 */
export function isOwnWordsExposure(surface: string, origin: string): boolean {
  return surface === 'peer'
    || OWN_WORDS_ORIGIN_RE.test(origin.replace(/^(?:(?:handoff-v2-prior|cluster-replica):)+/, ''));
}

/**
 * Sessions written to from one of the user's own sign-ins or machines lose the mark that held them
 * to reading, the permanent ceiling that came with it, and the user's own words among their outside
 * text. Sessions a chat channel or Home Assistant wrote to stay as they are. The level stays as
 * stored: the one the session had before was not recorded, and the user can raise it again.
 */
function unlockSessionsOfOwnSignIns(db: Database): void {
  const exposures = db
    .query<{ session_id: string; surface: string; origin: string }, []>('SELECT session_id, surface, origin FROM session_exposure')
    .all();
  const channelSessions = new Set(
    db.query<{ session_id: string }, []>('SELECT session_id FROM channel_session_bindings').all().map((r) => r.session_id),
  );
  for (const e of exposures) {
    if (e.surface === 'channel' && !isOwnWordsExposure(e.surface, e.origin)) channelSessions.add(e.session_id);
  }
  const deleteExposure = db.query('DELETE FROM session_exposure WHERE session_id = ? AND surface = ? AND origin = ?');
  for (const e of exposures) {
    if (!channelSessions.has(e.session_id) && isOwnWordsExposure(e.surface, e.origin)) {
      deleteExposure.run(e.session_id, e.surface, e.origin);
    }
  }

  const deleteSetting = db.query('DELETE FROM settings WHERE key = ?');
  const unlocked = new Set(
    db.query<{ session_id: string }, []>('SELECT session_id FROM daemon_peer_sessions').all().map((r) => r.session_id),
  );
  const rows = db
    .query<{ key: string; value_json: string }, []>("SELECT key, value_json FROM settings WHERE key GLOB 'session.overrides.*'")
    .all();
  for (const row of rows) {
    const sessionId = row.key.slice('session.overrides.'.length);
    if (channelSessions.has(sessionId)) continue;
    let overrides: unknown;
    try {
      overrides = JSON.parse(row.value_json);
    } catch {
      continue;
    }
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) continue;
    const { turnInputParty, ...kept } = overrides as Record<string, unknown>;
    const party = turnInputParty as { readonly party?: unknown; readonly who?: unknown } | null | undefined;
    if (party?.party !== 'other' || typeof party.who !== 'string' || !OWN_SIGN_IN_RE.test(party.who)) continue;
    if (Object.keys(kept).length > 0) {
      db.query('UPDATE settings SET value_json = ? WHERE key = ?').run(JSON.stringify(kept), row.key);
    } else {
      deleteSetting.run(row.key);
    }
    unlocked.add(sessionId);
  }
  for (const sessionId of unlocked) {
    if (!channelSessions.has(sessionId)) deleteSetting.run(`session.ceiling.${sessionId}`);
  }
}

/** Nothing is another machine's any more; a run stays marked when one of its sessions read outside text. */
const OWN_MACHINES_SQL = `
  DELETE FROM daemon_peer_sessions;
  UPDATE daemon_workflow_run_taint
    SET peer_exposed = 0,
        exposed = EXISTS (
          SELECT 1 FROM daemon_workflow_run_sessions AS step
          JOIN session_exposure AS e ON e.session_id = step.session_id
          WHERE step.run_id = daemon_workflow_run_taint.run_id
        )
    WHERE peer_exposed = 1;
`;

/** Rooms list the user's own devices as the owner, not as further members. */
const OWN_DEVICE_ROOMS_SQL = `
  DELETE FROM room_participants
    WHERE principal_id GLOB 'device:*'
      AND EXISTS (
        SELECT 1 FROM room_participants AS kept
        WHERE kept.room_id = room_participants.room_id
          AND (
            kept.principal_id = 'owner'
            OR (kept.principal_id GLOB 'device:*' AND kept.rowid < room_participants.rowid)
          )
      );
  UPDATE room_participants SET principal_id = 'owner', kind = 'owner', display_name = 'Owner', role = 'owner'
    WHERE principal_id GLOB 'device:*';
  UPDATE room_messages SET sender_id = 'owner', sender_kind = 'owner', sender_display_name = 'Owner'
    WHERE sender_id GLOB 'device:*';
  UPDATE rooms SET created_by = 'owner' WHERE created_by GLOB 'device:*';
`;

function makeEverythingTheOwners(db: Database): void {
  unlockSessionsOfOwnSignIns(db);
  runStatements(db, OWN_MACHINES_SQL);
  runStatements(db, OWN_DEVICE_ROOMS_SQL);
}

/** The channel or Home Assistant entry a message of the user left among a session's outside text. */
function isOwnChannelExposure(surface: string, origin: string): boolean {
  return surface === 'channel'
    ? !isOwnWordsExposure(surface, origin)
    : surface.startsWith('channel:') && surface !== 'channel:telegram-delegated';
}

/**
 * Sessions the user wrote to from a chat channel or Home Assistant lose the mark that held them to
 * reading, the level and permanent ceiling that came with it, and the user's own words among their
 * outside text. A session stays as it is when a plugin's channel wrote to it, or a Telegram message let
 * through from the review: that is text from outside.
 */
function unlockSessionsOfOwnChannels(db: Database): void {
  const hasTable = (name: string): boolean =>
    db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
  const bindingColumns = db.query<{ name: string }, []>('PRAGMA table_info(channel_session_bindings)').all().map((c) => c.name);
  const bindings = db
    .query<{ channel_id: string; session_id: string; sender: string | null }, []>(
      `SELECT channel_id, session_id, ${bindingColumns.includes('sender_key') ? 'sender_key' : 'NULL'} AS sender FROM channel_session_bindings`,
    )
    .all();
  const exposures = db
    .query<{ session_id: string; surface: string; origin: string }, []>('SELECT session_id, surface, origin FROM session_exposure')
    .all();
  const reviewed = hasTable('mod_channel_delegated_reviews')
    ? db
      .query<{ channel_id: string; sender: string }, []>("SELECT DISTINCT channel_id, sender FROM mod_channel_delegated_reviews WHERE state = 'approved'")
      .all()
    : [];
  const isFromOutside = (channelId: string, sender: string | null): boolean =>
    channelId.startsWith('plugin:')
    || reviewed.some((r) => r.channel_id === channelId && (sender === null || r.sender === sender));

  const written = new Set<string>();
  const outside = new Set<string>();
  const bound = new Set<string>();
  for (const b of bindings) {
    bound.add(`${b.channel_id}\n${b.session_id}`);
    (isFromOutside(b.channel_id, b.sender) ? outside : written).add(b.session_id);
  }
  for (const e of exposures) {
    if (e.surface === 'channel:telegram-delegated') outside.add(e.session_id);
    if (!isOwnChannelExposure(e.surface, e.origin)) continue;
    const isInherited = e.surface === 'channel' && !bound.has(`${e.origin}\n${e.session_id}`);
    (isInherited && isFromOutside(e.origin, null) ? outside : written).add(e.session_id);
  }

  const deleteExposure = db.query('DELETE FROM session_exposure WHERE session_id = ? AND surface = ? AND origin = ?');
  for (const e of exposures) {
    if (!written.has(e.session_id) || outside.has(e.session_id)) continue;
    if (isOwnChannelExposure(e.surface, e.origin) || isOwnWordsExposure(e.surface, e.origin)) {
      deleteExposure.run(e.session_id, e.surface, e.origin);
    }
  }

  const deleteSetting = db.query('DELETE FROM settings WHERE key = ?');
  const readOverrides = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?');
  const clearOrigin = db.query(`
    UPDATE daemon_session_provenance SET is_trigger_origin = 0
      WHERE session_id = ? AND is_delegated_child = 0 AND delegation_depth = 0
        AND session_id NOT IN (SELECT session_id FROM daemon_workflow_run_sessions)
  `);
  const deleteTriggerOrigin = hasTable('mod_trigger_origin_sessions')
    ? db.query('DELETE FROM mod_trigger_origin_sessions WHERE session_id = ? AND trigger_id IS NULL')
    : undefined;
  const recountRuns = db.query(`
    UPDATE daemon_workflow_run_taint
      SET exposed = EXISTS (
        SELECT 1 FROM daemon_workflow_run_sessions AS step
        JOIN session_exposure AS e ON e.session_id = step.session_id
        WHERE step.run_id = daemon_workflow_run_taint.run_id
      )
      WHERE run_id IN (SELECT run_id FROM daemon_workflow_run_sessions WHERE session_id = ?)
  `);
  for (const sessionId of written) {
    if (outside.has(sessionId)) continue;
    recountRuns.run(sessionId);
    if (clearOrigin.run(sessionId).changes > 0) deleteTriggerOrigin?.run(sessionId);

    const key = `session.overrides.${sessionId}`;
    let overrides: unknown;
    try {
      overrides = JSON.parse(readOverrides.get(key)?.value_json ?? 'null');
    } catch {
      continue;
    }
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) continue;
    const { turnInputParty, ...rest } = overrides as Record<string, unknown>;
    if ((turnInputParty as { readonly party?: unknown } | null | undefined)?.party !== 'other') continue;
    const { permissionMode, autonomyLevel: _level, ...others } = rest;
    const kept = permissionMode === 'plan' ? others : rest;
    if (Object.keys(kept).length > 0) {
      db.query('UPDATE settings SET value_json = ? WHERE key = ?').run(JSON.stringify(kept), key);
    } else {
      deleteSetting.run(key);
    }
    deleteSetting.run(`session.ceiling.${sessionId}`);
  }
}

/**
 * Every room was held to `ask`, and so were the chats of its agents, whatever level was picked in them, and what was begun from
 * those. A chat of a channel or of another machine has a limit of its own, which stays.
 */
function freeRoomsOfLevel(db: Database): void {
  const chats = db.query<{ id: string; ceiling: string | null; overrides: string | null }, []>(`
    WITH RECURSIVE held(id) AS (
      SELECT p.session_id FROM rooms r JOIN room_participants p ON p.room_id = r.id AND p.kind = 'agent' WHERE r.permission_ceiling = 'ask'
      UNION SELECT s.id FROM held JOIN sessions s ON s.parent_session_id = held.id
    )
    SELECT s.id, ceiling.value_json AS ceiling, own.value_json AS overrides
      FROM held JOIN sessions s ON s.id = held.id
      LEFT JOIN settings ceiling ON ceiling.key = 'session.ceiling.' || s.id
      LEFT JOIN settings own ON own.key = 'session.overrides.' || s.id
      WHERE s.id NOT IN (SELECT session_id FROM daemon_peer_sessions UNION SELECT session_id FROM channel_session_bindings)
  `).all();
  const deleteSetting = db.query('DELETE FROM settings WHERE key = ?');
  for (const { id, ceiling, overrides } of chats) {
    const limit = JSON.parse(ceiling ?? 'null') as { readonly permissionCeiling?: unknown } | null;
    const { permissionMode: _mode, autonomyLevel: _level, ...rest } = (JSON.parse(overrides ?? 'null') ?? {}) as Record<string, unknown>;
    const party = rest['turnInputParty'] as { readonly party?: unknown } | undefined;
    if (limit?.permissionCeiling !== 'ask' || party?.party === 'other') continue;
    deleteSetting.run(`session.ceiling.${id}`);
    if (Object.keys(rest).length === 0) deleteSetting.run(`session.overrides.${id}`);
    else db.query('UPDATE settings SET value_json = ? WHERE key = ?').run(JSON.stringify(rest), `session.overrides.${id}`);
  }
  db.exec("UPDATE rooms SET permission_ceiling = NULL WHERE permission_ceiling = 'ask'");
}

const DAEMON_ONE_OWNER_V3_CHECKSUM_SOURCE = [
  'unlock sessions marked by the user\'s own sign-ins and machines',
  OWN_MACHINES_SQL,
  OWN_DEVICE_ROOMS_SQL,
].join('\n');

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
  {
    version: 3,
    name: 'daemon_one_owner_v3',
    checksumSource: DAEMON_ONE_OWNER_V3_CHECKSUM_SOURCE,
    up: makeEverythingTheOwners,
  },
  {
    version: 4,
    name: 'daemon_own_channels_v4',
    checksumSource: 'unlock sessions marked by the user\'s own channel and Home Assistant messages',
    up(db) {
      unlockSessionsOfOwnChannels(db);
    },
  },
  {
    version: 6,
    name: 'daemon_driver_conversations_v6',
    checksumSource: `${DAEMON_DRIVER_CONVERSATIONS_DDL}\nEach outside program keeps its own model.`,
    up(db) {
      db.exec(DAEMON_DRIVER_CONVERSATIONS_DDL);
      giveProgramsTheirModel(db);
    },
  },
  {
    version: 7,
    name: 'daemon_program_conversations_v7',
    checksumSource: `${DAEMON_PROGRAM_CONVERSATIONS_DDL}\n${KNOWN_PROGRAM_CONVERSATIONS_SQL}`,
    up(db) {
      runStatements(db, DAEMON_PROGRAM_CONVERSATIONS_DDL);
      runStatements(db, KNOWN_PROGRAM_CONVERSATIONS_SQL);
    },
  },
  {
    version: 8,
    name: 'daemon_program_accounts_v8',
    checksumSource: DAEMON_PROGRAM_ACCOUNTS_DDL,
    up(db) {
      db.exec(DAEMON_PROGRAM_ACCOUNTS_DDL);
    },
  },
  {
    version: 9,
    name: 'daemon_one_account_each_v9',
    checksumSource: DAEMON_ONE_ACCOUNT_EACH_SQL,
    up(db) {
      // Of all accounts, before one takes the place of another.
      const off = whereProgramsWereOff(db);
      keepNamedAccounts(db);
      turnOffWhereProgramsWereOff(db, off);
      runStatements(db, DAEMON_ONE_ACCOUNT_EACH_SQL);
      goOnWithNamedAccounts(db);
      changeServersOfAccounts(db, (server) => ('profileId' in server ? [] : [server]));
    },
  },
  {
    version: 10,
    name: 'daemon_channel_replies_v10',
    checksumSource: `${DAEMON_CHANNEL_REPLIES_DDL}\nSessions whose last message came from a chat channel go on there.`,
    up(db) {
      db.exec(DAEMON_CHANNEL_REPLIES_DDL);
      findChatsOfSessions(db);
    },
  },
  {
    // Was only done where the servers are read, so a version that came back could not be given back what this changes.
    version: 11,
    name: 'daemon_mcp_servers_v11',
    checksumSource: 'MCP servers have their project, the header of their key and the variables that are no secret.',
    up: ensureMcpServersSchema,
  },
  {
    version: 12,
    name: 'daemon_channel_texts_v12',
    checksumSource: DAEMON_CHANNEL_TEXTS_DDL,
    up(db) {
      db.exec(DAEMON_CHANNEL_TEXTS_DDL);
    },
  },
  {
    version: 13,
    name: 'daemon_channel_texts_of_backups_v13',
    checksumSource: 'Texts to chats that came here in a backup are known by that.',
    up(db) {
      // The import has added it already when it found texts.
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(daemon_channel_texts)').all();
      if (columns.some(({ name }) => name === 'from_backup')) return;
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN from_backup INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 14,
    name: 'daemon_shared_chats_v14',
    checksumSource: DAEMON_SHARED_CHATS_DDL,
    up(db) {
      runStatements(db, DAEMON_SHARED_CHATS_DDL);
      // What was said before is looked up by the sender.
      ensureChannelSessionBindingsSchema(db);
    },
  },
  {
    // 4.4.0 took the third update for done when a statement of it had failed.
    version: 15,
    name: 'daemon_one_owner_again_v15',
    checksumSource: DAEMON_ONE_OWNER_V3_CHECKSUM_SOURCE,
    up: makeEverythingTheOwners,
  },
  {
    version: 16,
    name: 'daemon_channel_texts_tried_v16',
    checksumSource: 'A text to a chat keeps since when its beginning may have arrived, and whether it tells of a missing message.',
    up(db) {
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN tried_at INTEGER');
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN is_notice INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 17,
    name: 'daemon_unanswered_chats_v17',
    checksumSource: 'What a version up to 4.4.0 left open in the chats when it ended is brought to an end.',
    up(db) {
      // Only for a reply of such a version: whether it had noted that something was sent there since.
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN earlier_noted INTEGER');
      takeOverUnanswered(db);
    },
  },
  {
    version: 18,
    name: 'daemon_lent_devices_v18',
    checksumSource: `${DAEMON_LENT_DEVICES_DDL}\nWhat the agent asks of a device belongs to the session that waits for it.`,
    up: ensurePhoneCommandsSchema,
  },
  {
    version: 19,
    name: 'daemon_step_tool_begun_v19',
    checksumSource: 'The session of a workflow step keeps whether the tool of the step has begun.',
    up(db) {
      // Stays empty where nothing is known: a step of an earlier version, or one in which an agent works.
      db.exec('ALTER TABLE daemon_workflow_run_sessions ADD COLUMN tool_begun INTEGER');
    },
  },
  {
    version: 20,
    name: 'daemon_answered_by_user_v20',
    checksumSource: 'A session that a workflow began keeps whether the user answers it.',
    up(db) {
      db.exec('ALTER TABLE daemon_session_provenance ADD COLUMN is_answered_by_user INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 21,
    name: 'daemon_copied_calls_v21',
    checksumSource: DAEMON_COPIED_CALLS_DDL,
    up(db) {
      runStatements(db, DAEMON_COPIED_CALLS_DDL);
    },
  },
  {
    version: 22,
    name: 'daemon_assistant_files_v22',
    checksumSource: DAEMON_ASSISTANT_FILES_DDL,
    up(db) {
      runStatements(db, DAEMON_ASSISTANT_FILES_DDL);
    },
  },
  {
    version: 23,
    name: 'daemon_channel_replies_of_several_v23',
    checksumSource: DAEMON_CHANNEL_REPLIES_OF_SEVERAL_DDL,
    up(db) {
      runStatements(db, DAEMON_CHANNEL_REPLIES_OF_SEVERAL_DDL);
    },
  },
  {
    version: 24,
    name: 'daemon_passed_messages_v24',
    checksumSource: DAEMON_PASSED_MESSAGES_DDL,
    up(db) {
      runStatements(db, DAEMON_PASSED_MESSAGES_DDL);
    },
  },
  {
    version: 25,
    name: 'daemon_channel_texts_of_machines_v25',
    checksumSource: 'A text of the assistant to a chat can be sent by another machine, which knows it by a key and finds it by what the first one has noted.',
    up(db) {
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN key TEXT');
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN at INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN found_by TEXT');
      db.exec('ALTER TABLE daemon_channel_texts ADD COLUMN from_machine_at INTEGER');
      db.exec('CREATE UNIQUE INDEX daemon_channel_texts_by_key ON daemon_channel_texts(key)');
    },
  },
  {
    version: 26,
    name: 'daemon_agents_elsewhere_v26',
    checksumSource: DAEMON_AGENTS_ELSEWHERE_DDL,
    up(db) {
      runStatements(db, DAEMON_AGENTS_ELSEWHERE_DDL);
    },
  },
  {
    version: 27,
    name: 'daemon_settings_in_their_kind_v27',
    checksumSource: 'What was typed for a setting, such as "off", is kept as the setting understands it.',
    up: keepSettingsInTheirKind,
  },
  {
    version: 28,
    name: 'daemon_rooms_at_general_level_v28',
    checksumSource: 'Rooms that nobody gave a limit, and the chats that were made for their agents, follow the general level.',
    up: freeRoomsOfLevel,
  },
  {
    version: 29,
    name: 'daemon_taken_out_messages_v29',
    checksumSource: DAEMON_TAKEN_OUT_MESSAGES_DDL,
    up(db) {
      runStatements(db, DAEMON_TAKEN_OUT_MESSAGES_DDL);
    },
  },
  {
    version: 30,
    name: 'daemon_shared_chats_as_shown_v30',
    checksumSource: 'What was taken out of a chat is not given to the other machines, unless a summary stands for it.',
    up(db) {
      db.exec('ALTER TABLE daemon_shared_chats ADD COLUMN is_summed_up INTEGER NOT NULL DEFAULT 0');
      const hasLeft = `
        session_id <> '' AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = daemon_shared_chats.id AND messages.session_id = daemon_shared_chats.session_id)
      `;
      db.exec(`UPDATE daemon_shared_chats SET is_summed_up = 1 WHERE ${hasLeft} AND session_id IN (SELECT session_id FROM chat_summaries)`);
      const gone = `is_summed_up = 0 AND ${hasLeft}`;
      // The other machines are told after the start.
      db.exec(`INSERT OR IGNORE INTO daemon_taken_out_messages (id, node_id) SELECT id, '' FROM daemon_shared_chats WHERE ${gone}`);
      db.exec(`DELETE FROM daemon_shared_chats WHERE ${gone}`);
    },
  },
];

export function runDaemonMigrations(sink: EventSink): SchemaMigrationResult {
  return sink.runMigrations(DAEMON_MIGRATIONS_NAMESPACE, DAEMON_MIGRATIONS, {
    allowBaselineChecksumAdoption: true,
  });
}
