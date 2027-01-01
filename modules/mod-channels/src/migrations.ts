import type { Database } from 'bun:sqlite';
import { MOD_CHANNEL_PROFILES_DDL, MOD_CHANNEL_WAITING_MESSAGES_DDL } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_CHANNEL_MESSAGES_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_channel_messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    content TEXT NOT NULL,
    session_id TEXT,
    received_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_channel_messages_received ON mod_channel_messages(received_at);
`;

/** What was taken from Telegram and is not answered yet. */
const MOD_CHANNEL_FETCHED_UPDATES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_channel_fetched_updates (
    bot_id TEXT NOT NULL,
    update_id INTEGER NOT NULL,
    update_json TEXT NOT NULL,
    PRIMARY KEY (bot_id, update_id)
  );
`;

/** The messages to Telegram: after which number each went out, and the number Telegram gave it (see `telegram-delivery.ts`). */
const MOD_CHANNEL_TELEGRAM_SENDS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_channel_telegram_sends (
    id INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    channel_id TEXT NOT NULL,
    chat TEXT NOT NULL,
    after_number INTEGER NOT NULL,
    number INTEGER,
    is_compared INTEGER NOT NULL DEFAULT 0
  );
`;

/**
 * From when on a version after 4.4.0 asks for the messages of a channel. A message takes a moment to arrive, and the clock
 * of the service may go otherwise than the one here, so one that is missing can have been written before the last one that
 * is kept. Those that did arrive are known by their numbers.
 */
const HEARD_UP_TO = '(MAX(received_at) - 60000)';

export const MOD_CHANNELS_PROFILES_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_channels_profiles_v1_baseline',
    checksumSource: `${MOD_CHANNEL_PROFILES_DDL}\n${MOD_CHANNEL_MESSAGES_V1_DDL}\n-- additive-v1:project_id,listener_enabled`,
    up(db: Database): void {
      runStatements(db, `
        ${MOD_CHANNEL_PROFILES_DDL}
        ${MOD_CHANNEL_MESSAGES_V1_DDL}
      `);
      const profileCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_profiles)').all().map((c) => c.name),
      );
      if (!profileCols.has('project_id')) {
        db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN project_id TEXT');
      }
      if (!profileCols.has('listener_enabled')) {
        db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN listener_enabled INTEGER');
      }
    },
  },
  {
    version: 2,
    name: 'mod_channels_profiles_v2_listener_settings',
    checksumSource: '-- additive-v2:allowed_sender_ids_json,quarantine_non_owner',
    up(db: Database): void {
      const profileCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_profiles)').all().map((c) => c.name),
      );
      if (!profileCols.has('allowed_sender_ids_json')) {
        db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN allowed_sender_ids_json TEXT');
      }
      if (!profileCols.has('quarantine_non_owner')) {
        db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN quarantine_non_owner INTEGER NOT NULL DEFAULT 0');
      }
    },
  },
  {
    version: 3,
    name: 'mod_channels_profiles_v3_account_code',
    checksumSource: '-- additive-v3:account_code',
    up(db: Database): void {
      const profileCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_profiles)').all().map((c) => c.name),
      );
      if (!profileCols.has('account_code')) {
        db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN account_code TEXT');
      }
    },
  },
  {
    version: 4,
    name: 'mod_channels_profiles_v4_heard',
    checksumSource: '-- additive-v4:heard_json,from_last_message',
    up(db: Database): void {
      const profileCols = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_profiles)').all().map((c) => c.name),
      );
      if (profileCols.has('heard_json')) return;
      db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN heard_json TEXT');
      // What was written on ntfy since the last message that is kept here is fetched at the first start already.
      db.exec(`
        UPDATE mod_channel_profiles SET heard_json = (
          SELECT json_object('time', ${HEARD_UP_TO} / 1000, 'ids', json('[]'))
          FROM mod_channel_messages WHERE channel_id = mod_channel_profiles.id HAVING COUNT(*) > 0
        ) WHERE kind = 'ntfy' AND listener_enabled = 1
      `);
    },
  },
  {
    version: 5,
    name: 'mod_channels_profiles_v5_fetched_updates',
    checksumSource: MOD_CHANNEL_FETCHED_UPDATES_DDL,
    up(db: Database): void {
      db.exec(MOD_CHANNEL_FETCHED_UPDATES_DDL);
    },
  },
  {
    version: 6,
    name: 'mod_channels_profiles_v6_waiting_messages',
    checksumSource: MOD_CHANNEL_WAITING_MESSAGES_DDL,
    up(db: Database): void {
      db.exec(MOD_CHANNEL_WAITING_MESSAGES_DDL);
    },
  },
  {
    version: 7,
    name: 'mod_channels_profiles_v7_refused_by_telegram',
    checksumSource: '-- data-v7:listener_enabled of refused telegram channels',
    up(db: Database): void {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_channel_health'").get()) return;
      // Up to 4.4.0 a token that Telegram refused was stored as if the user had stopped the channel.
      db.exec(`
        UPDATE mod_channel_profiles SET listener_enabled = NULL
        WHERE kind = 'telegram' AND listener_enabled = 0 AND id IN (
          SELECT channel_id FROM mod_channel_health
          WHERE healthy = 0 AND (last_error LIKE '%HTTP 401%' OR last_error LIKE 'Telegram getUpdates failed: HTTP 403%')
        )
      `);
    },
  },
  {
    version: 8,
    name: 'mod_channels_profiles_v8_missed_messages',
    checksumSource: '-- data-v8:heard_json of slack and discord,from_last_message',
    up(db: Database): void {
      // What was written since the last message that is kept here, also during the update, arrives at the first start already.
      const last = `SELECT ${HEARD_UP_TO} AS at, MAX(instr(content, '<@') = 0) AS isOpen FROM mod_channel_messages WHERE channel_id = p.id HAVING COUNT(*) > 0`;
      db.exec(`
        UPDATE mod_channel_profiles AS p SET heard_json = (SELECT json_object(
          'position', CASE p.kind WHEN 'slack' THEN printf('%d.%03d000', at / 1000, at % 1000) ELSE CAST((at - 1420070400000) << 22 AS TEXT) END,
          'hearsAll', json(iif(p.kind = 'slack' AND isOpen, 'true', 'false'))
        ) FROM (${last})) WHERE kind IN ('slack', 'discord') AND enabled = 1 AND listener_enabled IS NOT 0
      `);
      db.exec('DROP INDEX IF EXISTS idx_channel_dedup_seen_at');
    },
  },
  {
    version: 9,
    name: 'mod_channels_profiles_v9_files_of_reviews',
    checksumSource: 'ALTER TABLE mod_channel_delegated_reviews ADD COLUMN files_json TEXT',
    up(db: Database): void {
      // A new home gets the table with this column.
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_delegated_reviews)').all();
      if (columns.length === 0 || columns.some(({ name }) => name === 'files_json')) return;
      db.exec('ALTER TABLE mod_channel_delegated_reviews ADD COLUMN files_json TEXT');
    },
  },
  {
    version: 10,
    name: 'mod_channels_profiles_v10_telegram_sends',
    checksumSource: MOD_CHANNEL_TELEGRAM_SENDS_DDL,
    up(db: Database): void {
      db.exec(MOD_CHANNEL_TELEGRAM_SENDS_DDL);
    },
  },
  {
    version: 11,
    name: 'mod_channels_profiles_v11_failing_since',
    checksumSource: 'ALTER TABLE mod_channel_health ADD COLUMN failing_since INTEGER',
    up(db: Database): void {
      // A new home gets the table with this column.
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_health)').all();
      if (columns.length === 0 || columns.some(({ name }) => name === 'failing_since')) return;
      db.exec('ALTER TABLE mod_channel_health ADD COLUMN failing_since INTEGER');
    },
  },
  {
    version: 12,
    name: 'mod_channels_profiles_v12_chat_id',
    checksumSource: 'ALTER TABLE mod_channel_profiles ADD COLUMN chat_id TEXT',
    up(db: Database): void {
      // A new home gets the table with this column.
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_profiles)').all();
      if (columns.some(({ name }) => name === 'chat_id')) return;
      db.exec('ALTER TABLE mod_channel_profiles ADD COLUMN chat_id TEXT');
    },
  },
  {
    version: 13,
    name: 'mod_channels_profiles_v13_is_deaf',
    checksumSource: 'ALTER TABLE mod_channel_health ADD COLUMN is_deaf INTEGER NOT NULL DEFAULT 0',
    up(db: Database): void {
      // A new home gets the table with this column.
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(mod_channel_health)').all();
      if (columns.length === 0 || columns.some(({ name }) => name === 'is_deaf')) return;
      db.exec('ALTER TABLE mod_channel_health ADD COLUMN is_deaf INTEGER NOT NULL DEFAULT 0');
    },
  },
];
