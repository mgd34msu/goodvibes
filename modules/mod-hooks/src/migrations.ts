import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const MOD_HOOKS_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_hooks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    stage TEXT NOT NULL,
    tool_pattern TEXT NOT NULL,
    action TEXT NOT NULL,
    message TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    runner TEXT,
    command TEXT,
    url TEXT,
    async_background INTEGER NOT NULL DEFAULT 0,
    allow_internal INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS mod_hook_traces (
    id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL,
    rule_name TEXT NOT NULL,
    stage TEXT NOT NULL,
    target TEXT NOT NULL,
    decision TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_hook_traces_created ON mod_hook_traces(created_at DESC);
`;

export const MOD_HOOKS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_hooks_v1_baseline',
    checksumSource: `${MOD_HOOKS_V1_DDL}\n-- additive-v1:runner,command,url,async_background,allow_internal`,
    up(db: Database): void {
      runStatements(db, MOD_HOOKS_V1_DDL);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_hooks)').all().map((c) => c.name));
      if (!cols.has('runner')) db.exec('ALTER TABLE mod_hooks ADD COLUMN runner TEXT');
      if (!cols.has('command')) db.exec('ALTER TABLE mod_hooks ADD COLUMN command TEXT');
      if (!cols.has('url')) db.exec('ALTER TABLE mod_hooks ADD COLUMN url TEXT');
      if (!cols.has('async_background')) db.exec('ALTER TABLE mod_hooks ADD COLUMN async_background INTEGER NOT NULL DEFAULT 0');
      if (!cols.has('allow_internal')) db.exec('ALTER TABLE mod_hooks ADD COLUMN allow_internal INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 2,
    name: 'mod_hooks_v2_timeout',
    checksumSource: '-- additive-v2:timeout_seconds',
    up(db: Database): void {
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_hooks)').all().map((c) => c.name));
      if (!cols.has('timeout_seconds')) db.exec('ALTER TABLE mod_hooks ADD COLUMN timeout_seconds REAL');
    },
  },
  {
    // Up to here the no of a command or an address always refused, whatever had been chosen. What a hook refused stays refused.
    version: 3,
    name: 'mod_hooks_v3_refusing_as_before',
    checksumSource: '-- v3:command and http hooks that come beforehand and were set to warn or allow refuse',
    up(db: Database): void {
      db.exec("UPDATE mod_hooks SET action = 'deny' WHERE runner IN ('command', 'http') AND stage LIKE 'pre-%' AND action IN ('warn', 'allow')");
    },
  },
];
