import type { Database } from 'bun:sqlite';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';

export const MOD_TRIGGERS_OWNED_TABLES = [
  'mod_triggers',
  'mod_trigger_grants',
  'mod_trigger_firings',
  'mod_trigger_origin_sessions',
  'mod_trigger_rate_overflow',
] as const;

export function setupTriggerBusSubscriber(
  ctx: ModuleContext,
  cursorDb: Database,
  onBusEvent?: (env: EventEnvelope) => void,
): () => void {
  const ns = ctx.getStorageNamespace?.();
  const metaTable = ns?.tableName('bus_cursors');
  ns?.registerOwnedTables(metaTable ? [...MOD_TRIGGERS_OWNED_TABLES, metaTable] : MOD_TRIGGERS_OWNED_TABLES);

  let lastProcessedSeq = 0;
  if (metaTable) {
    cursorDb.exec(`
      CREATE TABLE IF NOT EXISTS ${metaTable} (
        key TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    try {
      const row = cursorDb
        .query<{ last_seq: number }, []>(`SELECT last_seq FROM ${metaTable} WHERE key = 'last_seen'`)
        .get();
      if (row && typeof row.last_seq === 'number' && Number.isFinite(row.last_seq)) {
        lastProcessedSeq = row.last_seq;
      }
    } catch {
      // Ignore cursor read errors during startup
    }
  }

  const unsub = ctx.subscribeEvents?.((env) => {
    if (env.seq > 0 && env.seq <= lastProcessedSeq) {
      return;
    }
    if (env.seq > 0) {
      lastProcessedSeq = env.seq;
      if (metaTable) {
        try {
          cursorDb.query(
            `INSERT INTO ${metaTable} (key, last_seq, updated_at) VALUES ('last_seen', ?, ?)
             ON CONFLICT(key) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
          ).run(env.seq, env.ts);
        } catch {
          // Ignore cursor write errors during shutdown
        }
      }
    }
    onBusEvent?.(env);
  }, { domains: ['turn', 'approval', 'checkpoint'] });

  return () => {
    unsub?.();
  };
}
