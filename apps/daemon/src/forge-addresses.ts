import type { ForgeId, RepositoryFinder, RepositoryNames } from '@goodvibes/contracts';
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

/** The server that a stored token is for. Its address can be stored as a reference such as `op://…`. */
export function serverOfToken(secrets: Pick<EncryptedSecretsStore, 'resolveRef' | 'savedFor'>, key: string): string | undefined {
  const isFor = secrets.savedFor(key);
  return isFor && !/^https?:/i.test(isFor) ? secrets.resolveRef(isFor, {}) ?? isFor : isFor;
}

/** The repository of a folder at the server that the calls of a forge go to. A key is never sent to where a remote leads. */
export function createRepositoryFinder(secrets: Keys, c: VcsContainmentOptions): RepositoryFinder {
  return async <F extends ForgeId>(forge: F, folder: string): Promise<RepositoryNames[F] | undefined> => {
    const { repositories } = await readProjectRemotes(folder, forgeAddresses(secrets), c);
    const own: RepositoryNames[ForgeId] | undefined = repositories.find((one) => one.forge === forge && one.isSetUp);
    return own as RepositoryNames[F] | undefined;
  };
}
