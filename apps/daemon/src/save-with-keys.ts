import type { Database } from 'bun:sqlite';

/**
 * Saves keys and what belongs to them in the database, both or neither: a new key never stands beside the address it is
 * not for. `saveKeys` returns what puts the former ones back, as `setAll` of the store does.
 */
export function saveWithKeys(db: Database, saveRest: () => void, saveKeys: () => () => void): void {
  let putBack: (() => void) | undefined;
  try {
    db.transaction(() => {
      saveRest();
      putBack = saveKeys();
    })();
  } catch (err) {
    try {
      putBack?.();
    } catch {
      // What went wrong first is what the person has to know.
    }
    throw err;
  }
}
