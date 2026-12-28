import type { HostKey, NamedHost } from '@goodvibes/client-runtime/hosts';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

interface HostOfKey extends NamedHost {
  readonly tokenRef?: string | undefined;
}

const VAULT = 'vault:';
const VARIABLE = 'env:';
/** How the names begin that pairing stores a key under. */
const KEY_OF_HOSTS = 'host.';

/** The vault of this computer. The service may have it open too. With `writesAside` nothing else in this program waits while it is written. */
export async function openVault(dataDir: string, { writesAside = false } = {}): Promise<EncryptedSecretsStore> {
  const [{ EncryptedSecretsStore }, { createContainedKeychainRunner }] = await Promise.all([
    import('@goodvibes/secrets'),
    import('@goodvibes/sandbox'),
  ]);
  try {
    return await EncryptedSecretsStore.open(dataDir, { leaveKeyInPlace: true, keychainRunner: createContainedKeychainRunner(), writesAside });
  } catch (err) {
    throw await withWayOut(err, dataDir);
  }
}

/** When the stored passwords and keys can't be opened, the error names the command to go on without them, too. */
export async function withWayOut(err: unknown, dataDir: string, copiedTo = dataDir): Promise<unknown> {
  const [{ VaultShutError }, { whyItWaits }] = await Promise.all([import('@goodvibes/secrets'), import('@goodvibes/kernel')]);
  if (!(err instanceof VaultShutError)) return err;
  return new Error(whyItWaits(dataDir, { why: err.message.replaceAll(copiedTo, dataDir), wayOut: 'without-secrets' }));
}

/** What was stored under a name by hand is the key itself. */
function readKept(kept: string): HostKey {
  if (!kept.startsWith('{')) return { token: kept.trim() };
  try {
    const read = JSON.parse(kept) as Partial<HostKey>;
    return { ...read, token: read.token ?? '' };
  } catch {
    // The reason would show a part of the key.
    return { token: '' };
  }
}

/** The key of a saved host, or nothing when none was ever stored for it. */
export async function readHostKey(dataDir: string, host: HostOfKey): Promise<HostKey | undefined> {
  if (host.tokenRef?.startsWith(VARIABLE)) {
    const name = host.tokenRef.slice(VARIABLE.length);
    const token = process.env[name]?.trim();
    if (!token) throw new Error(`The key of “${host.label}” is to come from the variable ${name}, and that isn't set here.`);
    return { token };
  }
  if (!host.tokenRef?.startsWith(VAULT)) return undefined;
  const kept = (await openVault(dataDir)).get(host.tokenRef.slice(VAULT.length));
  const key = kept === undefined ? undefined : readKept(kept);
  return key?.token ? key : undefined;
}

/** Stores the key of a host. The answer is what the saved host names it with. */
export function storeHostKey(secrets: EncryptedSecretsStore, host: HostOfKey, key: HostKey): string {
  secrets.set(`host.${host.id}.token`, JSON.stringify(key), 'daemon-needed');
  return `${VAULT}host.${host.id}.token`;
}

/** Deletes what was stored for a host. A name that somebody gave a key of their own isn't touched. */
export async function deleteHostKey(dataDir: string, { tokenRef }: HostOfKey): Promise<void> {
  if (tokenRef?.startsWith(`${VAULT}${KEY_OF_HOSTS}`)) (await openVault(dataDir)).delete(tokenRef.slice(VAULT.length));
}
