import type { Database } from 'bun:sqlite';
import { MOD_CHANNEL_PROFILES_DDL } from '@goodvibes/contracts';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';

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

export const MOD_CHANNELS_PROFILES_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_channels_profiles_v1_baseline',
    checksumSource: `${MOD_CHANNEL_PROFILES_DDL}\n${MOD_CHANNEL_MESSAGES_V1_DDL}\n-- additive-v1:project_id,listener_enabled`,
    up(db: Database): void {
      db.exec(`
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
          SELECT json_object('time', MAX(received_at) / 1000, 'ids', json('[]'))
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
    version: 8,
    name: 'mod_channels_profiles_v8_missed_messages',
    checksumSource: '-- data-v8:heard_json of slack and discord,from_last_message',
    up(db: Database): void {
      // What was written since the last message that is kept here, also during the update, arrives at the first start already.
      const last = 'SELECT MAX(received_at) AS at, MAX(instr(content, \'<@\') = 0) AS isOpen FROM mod_channel_messages WHERE channel_id = p.id HAVING COUNT(*) > 0';
      db.exec(`
        UPDATE mod_channel_profiles AS p SET heard_json = (SELECT json_object(
          'position', CASE p.kind WHEN 'slack' THEN printf('%d.%03d000', at / 1000, at % 1000) ELSE CAST((at - 1420070400000) << 22 AS TEXT) END,
          'hearsAll', json(iif(p.kind = 'slack' AND isOpen, 'true', 'false'))
        ) FROM (${last})) WHERE kind IN ('slack', 'discord') AND enabled = 1 AND listener_enabled IS NOT 0
      `);
      db.exec('DROP INDEX IF EXISTS idx_channel_dedup_seen_at');
    },
  },
];
