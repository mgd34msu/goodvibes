import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { DECISION_LOG_VERSION, openDecisionLog } from '@goodvibes/judgment';
import {
  CLAUDE_COST_MIGRATIONS,
  CLAUDE_COST_MIGRATIONS_NAMESPACE,
  CORE_MIGRATIONS,
  deleteAside,
  getSchemaVersion,
  listAppliedMigrations,
  runSchemaMigrations,
  type RunSchemaMigrationsOptions,
  type SchemaMigrationSpec,
} from '@goodvibes/kernel';
import { openUsageDatabase, USAGE_HISTORY_MIGRATIONS, USAGE_HISTORY_MIGRATIONS_NAMESPACE } from '@goodvibes/usage-history';
import { giveAccountsBack } from './multi-account-rollback.ts';
import { DAEMON_MIGRATIONS, DAEMON_MIGRATIONS_NAMESPACE } from './daemon-migrations.ts';

/** A database whose structure can differ from one version of GoodVibes to the next. */
export interface KnownDatabase {
  readonly path: string;
  /** Whether one is laid out as this version does it, not yet, or by a later version. */
  structureOf(db: Database): 'older' | 'same' | 'newer';
  /** Opens one, made anew or brought up to date. */
  open(path: string): Database;
  /**
   * For what an update has moved elsewhere, and what the older version doesn't know. Called with the older database as
   * `main`, the same with the updates as `base` and the newer one as `newer`, before what was done since is taken over.
   * What it returns is called after that.
   */
  readonly giveBack?: ((db: Database) => () => void) | undefined;
}

type Updates = readonly [namespace: string, updates: readonly SchemaMigrationSpec[], options?: RunSchemaMigrationsOptions];

function structureAfter(db: Database, all: readonly Updates[]): 'older' | 'same' | 'newer' {
  if (all.some(([namespace, updates]) => getSchemaVersion(db, namespace) > (updates.at(-1)?.version ?? 0))) return 'newer';
  return all.some(([namespace, updates]) => {
    const applied = new Set(listAppliedMigrations(db, namespace).map(({ version }) => version));
    return updates.some(({ version }) => !applied.has(version));
  }) ? 'older' : 'same';
}

/** The updates that GoodVibes itself makes to its main database. The modules make theirs when they start. */
const MAIN_UPDATES: readonly Updates[] = [
  ['core', CORE_MIGRATIONS],
  [CLAUDE_COST_MIGRATIONS_NAMESPACE, CLAUDE_COST_MIGRATIONS],
  [DAEMON_MIGRATIONS_NAMESPACE, DAEMON_MIGRATIONS, { allowBaselineChecksumAdoption: true }],
];

export function mainDatabase(path: string): KnownDatabase {
  return {
    path,
    structureOf: (db) => structureAfter(db, MAIN_UPDATES),
    giveBack(db) {
      deleteAside(db, 'newer');
      return giveAccountsBack(db);
    },
    open(at) {
      const db = new Database(at);
      try {
        db.exec('PRAGMA foreign_keys = ON;');
        for (const [namespace, updates, options] of MAIN_UPDATES) runSchemaMigrations(db, namespace, updates, options);
        return db;
      } catch (err) {
        db.close();
        throw err;
      }
    },
  };
}

/** The ones beside it: what Jev decided, and what the programs used. */
export function otherDatabases(dataDir: string): readonly KnownDatabase[] {
  return [
    {
      path: join(dataDir, 'decisions.db'),
      structureOf(db) {
        const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
        if (version > DECISION_LOG_VERSION) return 'newer';
        return version < DECISION_LOG_VERSION ? 'older' : 'same';
      },
      open: openDecisionLog,
    },
    {
      path: join(dataDir, 'usage.db'),
      structureOf: (db) => structureAfter(db, [[USAGE_HISTORY_MIGRATIONS_NAMESPACE, USAGE_HISTORY_MIGRATIONS]]),
      open: openUsageDatabase,
    },
  ];
}
