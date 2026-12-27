import type { Database } from 'bun:sqlite';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

/**
 * Saves keys and what belongs to them in the database, both or neither. `saveKeys` returns what puts the former ones
 * back, as `setAll` of the store does.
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

/** For the start: the address of Home Assistant stood in a table up to 4.4 and is put beside its token here. */
export async function carryHomeAssistantAddress(db: Database, secrets: EncryptedSecretsStore): Promise<void> {
  const { addressToCarry, SAVED_ADDRESS } = await import('@goodvibes/mod-homeassistant/saved-address');
  try {
    const address = addressToCarry(db, secrets.get(SAVED_ADDRESS));
    if (address) secrets.setAll({ [SAVED_ADDRESS]: address });
  } catch (err) {
    console.warn(`[goodvibes-daemon] The address of Home Assistant is put beside its token at the next start: ${err instanceof Error ? err.message : String(err)}`);
  }
}
