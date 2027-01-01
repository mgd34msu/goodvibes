import type { Database } from 'bun:sqlite';
import type { SecretChanges } from '@goodvibes/contracts';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

/** Saves keys and what belongs to them in the database, both or neither. */
export function saveWithKeys(db: Database, secrets: Pick<EncryptedSecretsStore, 'save'>, keys: SecretChanges, saveRest: () => void): Promise<void> {
  return secrets.save(keys, (put) => {
    db.transaction(() => {
      saveRest();
      put();
    })();
  });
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
