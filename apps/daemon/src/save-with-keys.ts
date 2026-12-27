import type { Database } from 'bun:sqlite';
import { placesOfOlderKeys } from '@goodvibes/contracts';
import { PROVIDER_KEYS_SENT_TO } from '@goodvibes/driver-native';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

/**
 * Saves keys and what belongs to them in the database, both or neither: a new key never stands beside the address it is
 * not for. `saveKeys` returns what puts the former ones back, as `setAll` of the store does. Nothing puts them back when
 * the service ends between the two writes, so `saveKeys` also has to save what the keys are for: see `savedFor`.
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

/**
 * For the start: keys that were saved without what they are for are for what is saved with them now. GoodVibes up to 4.4
 * saved them so, also when it came back in between, and a key without it would go along to whatever address comes next.
 */
export function noteWhatKeysAreFor(secrets: EncryptedSecretsStore, places: Readonly<Record<string, string | undefined>>): void {
  orAtNextStart(() => { secrets.noteFor(places); });
}

function orAtNextStart(note: () => void): void {
  try {
    note();
  } catch (err) {
    console.warn(`[goodvibes-daemon] For which addresses the stored keys are is noted at the next start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The same for the keys whose address stands under a name beside them, saved or in the environment. That of Home
 * Assistant stood in a table up to 4.4 and is put beside its token here.
 */
export async function noteServersOfKeys(db: Database, secrets: EncryptedSecretsStore): Promise<void> {
  const { addressToCarry, SAVED_ADDRESS } = await import('@goodvibes/mod-homeassistant/saved-address');
  const home = addressToCarry(db, secrets.get(SAVED_ADDRESS));
  const saved = (name: string): string | undefined => (name === SAVED_ADDRESS && home ? home : secrets.get(name));
  noteWhatKeysAreFor(secrets, placesOfOlderKeys(saved, (name) => process.env[name], PROVIDER_KEYS_SENT_TO));
  if (home) orAtNextStart(() => { secrets.setAll({ [SAVED_ADDRESS]: home }); });
}
