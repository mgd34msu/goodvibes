import { noteOf, serversIn, SignInNeededError, whyNotRead, type ForgeId, type RepositoryFinder, type RepositoryNames } from '@goodvibes/contracts';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { type ForgeAddresses, readProjectRemotes, type VcsContainmentOptions } from '@goodvibes/vcs-git';

type Keys = Pick<EncryptedSecretsStore, 'resolveRef'>;

/** Where each forge is reached when an address was entered for it: with the other keys, or else in the environment. */
export function forgeAddresses(secrets: Keys): ForgeAddresses {
  const entered = (key: string): string | undefined => secrets.resolveRef(key, {})?.trim() || process.env[key]?.trim() || undefined;
  return {
    github: entered('GITHUB_API_BASE'),
    gitlab: entered('GITLAB_API_BASE'),
    forgejo: entered('FORGEJO_API_BASE'),
    bitbucket: entered('BITBUCKET_API_BASE'),
    'azure-devops': entered('AZURE_DEVOPS_API_BASE'),
  };
}

/**
 * The server that a stored token is for, or all of them, as they are noted with it. Its address can be stored as a
 * reference such as `op://…`: this refuses until the password manager has given it, and says that the server isn't known
 * when that one doesn't.
 */
export function serverOfToken(secrets: Pick<EncryptedSecretsStore, 'outsideKey' | 'resolveRef' | 'savedFor'>, key: string): string | undefined {
  const isFor = secrets.savedFor(key);
  return isFor && noteOf(serversIn(isFor).map((server) => {
    if (/^https?:/i.test(server)) return server;
    const kept = secrets.outsideKey(server, {});
    if (!kept) return server.includes('://') ? secrets.resolveRef(server, {}) ?? server : server;
    if (kept.value === undefined && kept.problem === undefined) throw new SignInNeededError(whyNotRead(key, kept));
    return kept.value ?? '';
  }));
}

/** The same for where there is time to wait for the password manager. */
export async function serverOfTokenAsync(
  secrets: Pick<EncryptedSecretsStore, 'outsideKey' | 'resolveRef' | 'resolveRefAsync' | 'savedFor'>,
  key: string,
): Promise<string | undefined> {
  await Promise.all(serversIn(secrets.savedFor(key) ?? '').map(async (server) => {
    const kept = secrets.outsideKey(server, {});
    // When it doesn't give the address, it is noted why.
    if (kept && kept.value === undefined) await secrets.resolveRefAsync(server, {}).catch(() => undefined);
  }));
  return serverOfToken(secrets, key);
}

/** The repository of a folder at the server that the calls of a forge go to. A key is never sent to where a remote leads. */
export function createRepositoryFinder(secrets: Keys, c: VcsContainmentOptions): RepositoryFinder {
  return async <F extends ForgeId>(forge: F, folder: string): Promise<RepositoryNames[F] | undefined> => {
    const { repositories } = await readProjectRemotes(folder, forgeAddresses(secrets), c);
    const own: RepositoryNames[ForgeId] | undefined = repositories.find((one) => one.forge === forge && one.isSetUp);
    return own as RepositoryNames[F] | undefined;
  };
}
