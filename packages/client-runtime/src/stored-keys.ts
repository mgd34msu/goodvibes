import type { ProgramRpcCall } from './program-models.ts';

/** Stores what was entered in one step, all of it or nothing: a new key never stands beside the address of the former one. */
export async function storeKeys(call: ProgramRpcCall, secrets: Readonly<Record<string, string>>): Promise<void> {
  const [only, ...others] = Object.entries(secrets);
  if (!only) return;
  if (others.length > 0) await call('secrets.setAll', { secrets });
  else await call('secrets.set', { key: only[0], value: only[1] });
}
