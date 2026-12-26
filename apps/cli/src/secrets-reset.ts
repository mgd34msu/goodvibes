/**
 * `goodvibes secrets reset`: for stored passwords and API keys that can't be opened any more. GoodVibes begins with none
 * then, and the files with the old ones are kept. A service that waits for the key goes on by itself.
 */
import { homeHolder, HomeLockBusyError, acquireHomeSingleWriterLock } from '@goodvibes/kernel';
import { createContainedKeychainRunner } from '@goodvibes/sandbox';
import { EncryptedSecretsStore, putVaultAside, saidOfSetAside, SecretStoreUnreadableError } from '@goodvibes/secrets';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface SecretsResetOptions {
  readonly dataDir: string;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
  /** Asks the person once. */
  readonly confirm: (question: string) => Promise<boolean>;
}

/** Why the stored passwords and keys can't be opened now. Undefined when they can. */
async function problemOf(dataDir: string): Promise<string | undefined> {
  try {
    (await EncryptedSecretsStore.openOnce(dataDir, { leaveKeyInPlace: true, keychainRunner: createContainedKeychainRunner() })).dispose();
    return undefined;
  } catch (err) {
    if (err instanceof SecretStoreUnreadableError) return err.message;
    throw err;
  }
}

export async function resetSecrets({ dataDir, output, out, errOut, confirm }: SecretsResetOptions): Promise<number> {
  const fail = (text: string): number => {
    const error = `${text} Nothing was changed.`;
    if (output === 'text') errOut(`${sanitizeDisplayText(error)}\n`);
    else out(`${JSON.stringify({ schemaVersion: 1, ok: false, error })}\n`);
    return 1;
  };
  const isBusy = (): string | undefined => {
    const holder = homeHolder(dataDir);
    return holder && holder.service !== 'waiting' ? new HomeLockBusyError(dataDir, holder.pid, holder.claimedAt).message : undefined;
  };
  const busy = isBusy();
  if (busy !== undefined) return fail(`${busy}.`);
  const problem = await problemOf(dataDir);
  if (problem === undefined) return fail('GoodVibes can open your stored passwords and API keys.');
  if (output === 'text') out(`${sanitizeDisplayText(problem)}\n`);
  if (!await confirm('GoodVibes can start without them. You then enter your passwords and API keys again. The files with the old ones are kept. Start without them?')) return 2;
  const busyNow = isBusy();
  if (busyNow !== undefined) return fail(`${busyNow}.`);
  // One that waits has the folder, and looks again by itself.
  const lock = homeHolder(dataDir) ? undefined : acquireHomeSingleWriterLock(dataDir, { retryMs: 0 });
  try {
    const setAside = putVaultAside(dataDir);
    out(output === 'text' ? `${sanitizeDisplayText(saidOfSetAside(setAside))}\n` : `${JSON.stringify({ schemaVersion: 1, ok: true, setAside })}\n`);
    return 0;
  } finally {
    lock?.release();
  }
}
