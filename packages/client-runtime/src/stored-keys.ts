import { keyInEnvironmentNote, storedKeysNote, type ListedKeys, type StoredKeys } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';
import type { AccessField } from './sign-in-fields.ts';

/**
 * Stores what was entered in one step, all of it or nothing: a new key never stands beside the address of the former
 * one. null takes one out. The answer says what else there is to know when a variable is used instead.
 */
export async function storeKeys(call: ProgramRpcCall, secrets: Readonly<Record<string, string | null>>): Promise<string | undefined> {
  const [only, ...others] = Object.entries(secrets);
  if (!only) return undefined;
  const answer = others.length > 0 || only[1] === null
    ? await call('secrets.setAll', { secrets })
    : await call('secrets.set', { key: only[0], value: only[1] });
  return storedKeysNote(answer as StoredKeys);
}

/**
 * The names that are taken from the environment GoodVibes was started with, whatever is stored under them. None when they
 * can't be read: the answer to storing one says it too.
 */
export const readNamesInEnvironment = (call: ProgramRpcCall): Promise<readonly string[]> =>
  call('secrets.list', {}).then((listed) => (listed as ListedKeys).inEnvironment ?? [], () => []);

/** What to say beside the field for a key, with why one that is entered there is not used now. */
export const keyFieldHelp = ({ key, help }: AccessField, inEnvironment: readonly string[]): string | undefined =>
  [help, inEnvironment.includes(key) ? keyInEnvironmentNote(key) : undefined].filter(Boolean).join(' ') || undefined;
