/** What is filled in where a person has the checks of a branch watched, in both apps. */
import type { ProjectRemotes } from '@goodvibes/contracts';

/** Where checks can be watched, and how a repository is written there. */
export const WATCHED_FORGES = [
  { id: 'github', name: 'GitHub', writtenAs: 'owner/name' },
  { id: 'gitlab', name: 'GitLab', writtenAs: 'group/name' },
  { id: 'forgejo', name: 'Forgejo or Gitea', writtenAs: 'owner/name' },
] as const;
type WatchedForge = (typeof WATCHED_FORGES)[number];
export type WatchedForgeId = WatchedForge['id'];

export const watchedForgeName = (forge: WatchedForgeId): string => WATCHED_FORGES.find(({ id }) => id === forge)?.name ?? forge;

export interface TypedBranchToWatch {
  readonly forge?: string | undefined;
  readonly repository?: string | undefined;
  readonly branch?: string | undefined;
}

export interface BranchToWatch {
  readonly forge: WatchedForge;
  readonly repository: string;
  /** Empty stands for the main branch. */
  readonly branch: string;
  /** The repository is on this server of the forge, and another one is set up. */
  readonly otherServer?: string | undefined;
  readonly isOfOpenProject: boolean;
  /** What `ci.watch.add` needs. Undefined until the repository is complete. */
  readonly complete?: { readonly forge: WatchedForgeId; readonly owner: string; readonly repo: string; readonly ref?: string } | undefined;
}

/** A group at GitLab can be in another one. */
function partsOf(repository: string, { id }: WatchedForge): { readonly owner: string; readonly repo: string } | undefined {
  const parts = repository.split('/').map((part) => part.trim());
  const repo = parts.pop() ?? '';
  const isWhole = repo !== '' && parts.every((part) => part !== '' && !/\s/.test(part)) && !/\s/.test(repo);
  return isWhole && (id === 'gitlab' ? parts.length > 0 : parts.length === 1) ? { owner: parts.join('/'), repo } : undefined;
}

/** The repository and the branch of the open project, until others are typed. */
export function branchToWatch(remotes: ProjectRemotes | undefined, typed: TypedBranchToWatch): BranchToWatch {
  const ofProject = (remotes?.repositories ?? []).flatMap((one) => {
    const forge = WATCHED_FORGES.find(({ id }) => id === one.forge);
    const name = one.forge === 'gitlab' ? one.projectPath : one.forge === 'github' || one.forge === 'forgejo' ? `${one.owner}/${one.repo}` : undefined;
    return forge && name !== undefined ? [{ ...one, forge, name }] : [];
  });
  const isNamed = ({ name }: { readonly name: string }): boolean => name.toLowerCase() === typed.repository?.trim().toLowerCase();
  const chosen = WATCHED_FORGES.find(({ id }) => id === typed.forge);
  const own = ofProject.find(({ forge, isSetUp }) => isSetUp && (!chosen || forge === chosen));
  const forge = chosen ?? ofProject.find((one) => isNamed(one) && one.isSetUp)?.forge ?? own?.forge ?? ofProject[0]?.forge ?? WATCHED_FORGES[0];
  const repository = typed.repository ?? own?.name ?? '';
  const elsewhere = own ? undefined : ofProject.find((one) => one.forge === forge && (repository === '' || isNamed(one)));
  const parts = partsOf(repository, forge);
  const inProject = parts && ofProject.find((one) => one.forge === forge && one.name.toLowerCase() === `${parts.owner}/${parts.repo}`.toLowerCase());
  // The branch of this folder says nothing about another repository.
  const branch = typed.branch ?? (inProject?.isSetUp ? remotes?.branch ?? inProject.mainBranch : undefined) ?? '';
  const ref = branch.trim();
  return {
    forge,
    repository,
    branch,
    otherServer: elsewhere?.server,
    isOfOpenProject: inProject !== undefined,
    complete: parts && { forge: forge.id, ...parts, ...(ref === '' ? {} : { ref }) },
  };
}
