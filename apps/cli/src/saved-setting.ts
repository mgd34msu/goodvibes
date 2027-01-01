import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A setting as it is saved on this computer, whether or not GoodVibes runs. Nothing when it isn't set; a database that
 * can't be read is told of, because what the setting forbids would otherwise be let through.
 */
export function savedSetting(dataDir: string, key: string): unknown {
  const dbPath = join(dataDir, 'goodvibes.db');
  if (!existsSync(dbPath)) return undefined;
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000;');
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()) return undefined;
    const row = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value_json) as unknown : undefined;
  } finally {
    db.close();
  }
}
