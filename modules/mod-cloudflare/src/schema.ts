import type { Database } from 'bun:sqlite';

/**
 * Lazily ensure the shared `mod_cloudflare_state` SQLite table exists.
 * Must only be invoked on first live read/write — never on module import or store construction.
 */
export function ensureCloudflareStateSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mod_cloudflare_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}
