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
];
