import { keyForAddress, type HostKey, type NamedHost } from '@goodvibes/client-runtime/hosts';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

interface HostOfKey extends NamedHost {
  readonly tokenRef?: string | undefined;
}

const VAULT = 'vault:';
const VARIABLE = 'env:';
/** Only what was stored for a host is ever sent to one. */
const KEY_OF_HOSTS = 'host.';

const vaultName = (host: HostOfKey): string | undefined => {
  const name = host.tokenRef?.startsWith(VAULT) ? host.tokenRef.slice(VAULT.length) : undefined;
  if (name !== undefined && !name.startsWith(KEY_OF_HOSTS)) {
    throw new Error(`The key of “${host.label}” has to be stored under a name that begins with "${KEY_OF_HOSTS}".`);
  }
  return name;
};

/** The vault of this computer. The service may have it open too. */
export async function openVault(dataDir: string): Promise<EncryptedSecretsStore> {
  const [{ EncryptedSecretsStore }, { createContainedKeychainRunner }] = await Promise.all([
    import('@goodvibes/secrets'),
    import('@goodvibes/sandbox'),
  ]);
  try {
    return await EncryptedSecretsStore.open(dataDir, { leaveKeyInPlace: true, keychainRunner: createContainedKeychainRunner() });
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

/** What was stored under a name by hand is the key itself, without an address. */
function readKept(kept: string): HostKey & { readonly address?: string | undefined } {
  if (!kept.startsWith('{')) return { token: kept.trim() };
  try {
    const read = JSON.parse(kept) as Partial<Record<'token' | 'deviceId' | 'relay' | 'address', string>>;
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
  const name = vaultName(host);
  if (name === undefined) return undefined;
  const kept = (await openVault(dataDir)).get(name);
  const key = kept === undefined ? undefined : readKept(kept);
  return key?.token ? keyForAddress(host, key) : undefined;
}

/** Stores the key of a host for its address. The answer is what the saved host names it with. */
export function storeHostKey(secrets: EncryptedSecretsStore, host: HostOfKey, key: HostKey): string {
  secrets.set(`host.${host.id}.token`, JSON.stringify({ ...key, address: host.url }), 'daemon-needed');
  return `${VAULT}host.${host.id}.token`;
}

/** Deletes what was stored for a host. A name that somebody gave a key of their own isn't touched. */
export async function deleteHostKey(dataDir: string, { tokenRef }: HostOfKey): Promise<void> {
  if (tokenRef?.startsWith(`${VAULT}${KEY_OF_HOSTS}`)) (await openVault(dataDir)).delete(tokenRef.slice(VAULT.length));
}
