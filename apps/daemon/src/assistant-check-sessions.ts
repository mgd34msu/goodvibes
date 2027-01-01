/** The chats in which the assistant has looked at something by itself. They stand only in the tree of its work, also while its module is off. */
import type { Database } from 'bun:sqlite';

export function looksIn(db: Database): string[] {
  // The module has never been on.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_assistant_rows'").get()) return [];
  return db.query<{ id: string }, []>(
    "SELECT id FROM sessions s WHERE is_agent = 1 AND EXISTS (SELECT 1 FROM mod_assistant_rows r WHERE r.kind = 'look' AND r.id = s.id)",
  ).all().map(({ id }) => id);
}
