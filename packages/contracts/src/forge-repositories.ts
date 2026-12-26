/** The parts of a repository's name, called as the calls of its forge call them. */
export interface RepositoryNames {
  readonly github: { readonly owner: string; readonly repo: string };
  readonly gitlab: { readonly projectPath: string };
  readonly forgejo: { readonly owner: string; readonly repo: string };
  readonly bitbucket: { readonly workspace: string; readonly repoSlug: string };
  readonly 'azure-devops': { readonly organization: string; readonly project: string; readonly repository: string };
}

export type ForgeId = keyof RepositoryNames;

/** A repository at one of the forges GoodVibes knows. */
export type ForgeRepository<F extends ForgeId = ForgeId> = {
  readonly [K in F]: {
    readonly forge: K;
    /** The address of the forge in a browser. */
    readonly server: string;
    /** The calls of this forge go to this server. Otherwise another one is set up for it. */
    readonly isSetUp: boolean;
  } & RepositoryNames[K];
}[F];

export type RemoteRepository<F extends ForgeId = ForgeId> = ForgeRepository<F> & {
  /** What Git calls it here. */
  readonly remote: string;
  /** The branch that it calls its main one, when Git has noted that here. */
  readonly mainBranch?: string | undefined;
};

/** What `git.remotes` answers for a folder. */
export interface ProjectRemotes {
  /** The branch that is checked out. */
  readonly branch?: string | undefined;
  /** First the one that this branch follows, else `origin`. Empty when no remote leads to a forge that GoodVibes knows. */
  readonly repositories: readonly RemoteRepository[];
}

/** Finds the repository of a folder at the server that is set up for a forge. */
export type RepositoryFinder = <F extends ForgeId>(forge: F, folder: string) => Promise<RepositoryNames[F] | undefined>;

const FORGE_NAMES: Readonly<Record<ForgeId, string>> = {
  github: 'GitHub', gitlab: 'GitLab', forgejo: 'Forgejo', bitbucket: 'Bitbucket', 'azure-devops': 'Azure DevOps',
};

/**
 * The repository that the agent means, of which it can leave out what is the same as in the project it works in.
 * @param parts what the call needs, the widest first
 */
export async function nameRepository<F extends ForgeId, P extends keyof RepositoryNames[F] & string>(
  forge: F,
  given: { readonly [K in P]?: string | undefined },
  parts: readonly P[],
  folder: string,
  find: RepositoryFinder | undefined,
): Promise<Record<P, string>> {
  const isWhole = parts.every((part) => given[part] !== undefined);
  const own: { readonly [part: string]: string } | undefined = isWhole ? undefined : await find?.(forge, folder);
  const name = {} as Record<P, string>;
  let isOwn = true;
  for (const part of parts) {
    // Below something else than the project's, its repository would be a guess.
    const value: string | undefined = given[part] ?? (isOwn ? own?.[part] : undefined);
    if (value === undefined) {
      const why = own ? '' : `This project has no remote at the ${FORGE_NAMES[forge]} that is set up. `;
      throw new Error(`${why}Name the repository with ${parts.join(', ')}.`);
    }
    isOwn &&= value === own?.[part];
    name[part] = value;
  }
  return name;
}
