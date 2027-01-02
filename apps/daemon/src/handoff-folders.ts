import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import { assertWithinWorkspace, realPath, removeTree } from '@goodvibes/sandbox';
import {
  commitsHere,
  execHardenedGit,
  findGitRepoRoot,
  importGitBundle,
  isKeptByHand,
  materializeHandoffWorktree,
  MissingCommitsError,
  removeManagedWorktree,
  removeWorktree,
  sanitizeHandoffSlug,
  setCommitNames,
  type HandoffWorktreeSource,
  type PackedHandoffRepository,
  type VcsContainmentOptions,
} from '@goodvibes/vcs-git';
import { isAdminPrincipal, isPrincipalAllowedProject, validateWorkspacePath, type AuthPrincipal } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { logProblem } from './log-problem.ts';
import { folderInWorktree } from './moved-project-folders.ts';
import { projectOfFolder } from './folder-project-lookup.ts';

const MAX_FIRST_COMMITS = 8;

const ShaSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);
const KeySchema = z.string().min(1).max(256);
/** A path below a folder; empty for the folder itself. */
const PathBelowSchema = z.string().max(4096).refine(
  (path) => !isAbsolute(path) && !path.includes('\0') && !path.split(/[/\\]/).includes('..'),
  { message: 'Must be a path below the folder' },
);

/** What says which project it is on a computer where it lies somewhere else. */
export const HandoffProjectSchema = z.object({
  /** Missing for a folder that is no project of GoodVibes. */
  id: KeySchema.optional(),
  name: z.string().min(1),
  /** Where it lies below the user's home folder. */
  inHome: PathBelowSchema.optional(),
  /** The whole path of a folder that does not lie there. */
  path: z.string().max(4096).optional(),
  /** Its folder in the repository; missing without Git. */
  inRepository: PathBelowSchema.optional(),
  /** Where the repository is hosted, `origin` first. */
  remotes: z.array(z.string()).optional(),
  firstCommits: z.array(ShaSchema).optional(),
});
type HandoffProject = z.infer<typeof HandoffProjectSchema>;

const HandoffPlaceSchema = z.object({
  project: KeySchema,
  /** The path below the project's folder. */
  inside: PathBelowSchema,
  worktree: KeySchema.optional(),
  /** The path below the top of the worktree. */
  inWorktree: PathBelowSchema.optional(),
});
type HandoffPlace = z.infer<typeof HandoffPlaceSchema>;

export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** A file that goes along with a chat. */
export const FileOfChatSchema = z.object({ sha256: Sha256Schema, sizeBytes: z.number().int().min(0) });
export type FileOfChat = z.infer<typeof FileOfChatSchema>;

/** The same with where it lies here. */
export interface FileHere extends FileOfChat {
  readonly path: string;
}

/** The folders a session and its agents work in, and their files when they travel along: `repository` says how. */
export const foldersSchema = <T extends z.ZodType>(repository: T) => z.object({
  projects: z.record(KeySchema, HandoffProjectSchema),
  worktrees: z.record(KeySchema, z.object({
    repository: KeySchema,
    headSha: ShaSchema.optional(),
    filesSha: ShaSchema,
    stagedSha: ShaSchema.optional(),
  })),
  repositories: z.record(KeySchema, repository),
  sessions: z.record(KeySchema, z.object({
    place: HandoffPlaceSchema,
    attached: z.array(z.object({ place: HandoffPlaceSchema, readOnly: z.boolean().optional() })),
    checkpoints: z.array(z.object({
      place: HandoffPlaceSchema,
      commitSha: ShaSchema,
      label: z.string(),
      turnId: z.string().optional(),
      messageId: z.string().optional(),
      groupId: z.string().optional(),
      keptByHand: z.boolean().optional(),
      createdAt: z.number().int(),
    })),
  })),
});

/** Each bundle is a file that goes along. The later ones only hold what the ones before it lack. */
export const HandoffFoldersSchema = foldersSchema(z.object({ bundles: z.array(FileOfChatSchema) }));
export type HandoffFolders = z.infer<typeof HandoffFoldersSchema>;

/** What a computer that is to take a chat in is asked before anything is packed for it. */
export const PrepareSchema = z.object({
  projects: z.record(KeySchema, HandoffProjectSchema),
  /** Those a session works in; the others are only folders beside them. */
  sessionProjects: z.array(KeySchema),
  /** The one of the chat itself. */
  rootProject: KeySchema,
  targetProjectId: KeySchema.optional(),
  repositories: z.record(KeySchema, z.object({
    projects: z.array(KeySchema),
    /** Commits it may have as well. */
    commits: z.array(ShaSchema),
  })),
});
export type Prepare = z.infer<typeof PrepareSchema>;

/** By repository. One that is not here is no Git repository on that computer, so nothing of it has to be packed. */
export const PreparedSchema = z.object({
  repositories: z.record(KeySchema, z.object({
    /** Which of the commits are there with all that came before them. Missing when that can't be said. */
    commits: z.array(ShaSchema).optional(),
  })),
});
export type Prepared = z.infer<typeof PreparedSchema>;

export const real = (path: string): string => {
  try { return realPath(path); } catch { return resolve(path); }
};

/** The path of `folder` below `top`, empty when it is `top`, undefined when it is elsewhere. */
function below(top: string, folder: string): string | undefined {
  const rel = relative(top, folder);
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? undefined : rel;
}

/** `git@host:owner/repo.git`, `ssh://git@host/owner/repo` and `https://host/owner/repo` name the same repository. */
function hostedAt(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('.') || trimmed.startsWith('~') || /^file:/i.test(trimmed)) return undefined;
  const parts = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed) ?? /^(?:[^@/]*@)?([^/:]+):(.+)$/.exec(trimmed);
  if (!parts) return undefined;
  return `${parts[1]!.toLowerCase()}/${parts[2]!.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')}`;
}

type Containment = Pick<Required<VcsContainmentOptions>, 'requireOsContainment'>;
export const containment = (daemon: Pick<DaemonContext, 'policy'>): Containment => ({ requireOsContainment: () => daemon.policy.requiresOsContainment() });

interface FolderHere {
  readonly repoRoot: string | null;
  readonly inRepository: string;
  readonly remotes: readonly string[];
  /** Why Git can't open the repository the folder lies in. */
  readonly unusable?: string;
}

async function lookAt(folder: string, c: Containment): Promise<FolderHere> {
  let unusable: string | undefined;
  const repoRoot = await findGitRepoRoot(folder, c).catch((err: unknown) => {
    unusable = err instanceof Error ? err.message : String(err);
    return null;
  });
  if (!repoRoot) return { repoRoot: null, inRepository: '', remotes: [], ...(unusable ? { unusable } : {}) };
  const listed = await execHardenedGit(repoRoot, ['remote', '-v'], c);
  const remotes = new Map<string, string>();
  for (const line of listed.ok ? listed.stdout.split('\n') : []) {
    const [name, url] = line.split('\t');
    const at = name && url?.endsWith(' (fetch)') ? hostedAt(url.slice(0, -' (fetch)'.length)) : undefined;
    if (at) remotes.set(name!, at);
  }
  return {
    repoRoot,
    inRepository: below(real(repoRoot), real(folder)) ?? '',
    remotes: [...new Set([...remotes].sort(([a], [b]) => Number(b === 'origin') - Number(a === 'origin')).map(([, at]) => at))],
  };
}

async function describeProject(folder: string, project: ProjectRecord | undefined, c: Containment, looked?: FolderHere): Promise<HandoffProject> {
  const here = looked ?? await lookAt(folder, c);
  const inHome = below(real(homedir()), real(folder));
  const about: HandoffProject = {
    ...(project ? { id: project.id } : {}),
    name: project?.name || basename(folder) || folder,
    ...(inHome === undefined ? { path: real(folder) } : { inHome }),
  };
  if (!here.repoRoot) return about;
  const first = await execHardenedGit(here.repoRoot, ['rev-list', '--max-parents=0', `--max-count=${MAX_FIRST_COMMITS}`, 'HEAD'], c);
  const shallow = (await execHardenedGit(here.repoRoot, ['rev-parse', '--is-shallow-repository'], c)).stdout.trim() !== 'false';
  const firstCommits = first.ok && !shallow ? first.stdout.split('\n').filter((sha) => ShaSchema.safeParse(sha).success) : [];
  return { ...about, inRepository: here.inRepository, remotes: [...here.remotes], firstCommits };
}

/** `unusable`: Git can't open the project's repository, so only its id tells whether one on another machine is the same. */
export async function describeProjectHere(
  daemon: Pick<DaemonContext, 'policy'>,
  project: ProjectRecord,
): Promise<{ readonly about: HandoffProject; readonly unusable?: string }> {
  const c = containment(daemon);
  const here = await lookAt(project.path, c);
  const about = await describeProject(project.path, project, c, here);
  if (!here.unusable) return { about };
  return { about: { ...about, inRepository: '', remotes: [], firstCommits: [] }, unusable: cannotOpen(project, here.unusable) };
}

const cannotOpen = (project: ProjectRecord, why: string): string => `Git can't open the repository of "${project.name}" (${project.path}): ${why}`;

/**
 * The same project on this computer: the same repository or, when neither has Git, the same place. One of which only
 * the name is the same may hold something else. Throws when it was not found and Git can't open a repository here.
 */
export async function findSameProject(daemon: Pick<DaemonContext, 'sink' | 'policy'>, sent: HandoffProject): Promise<ProjectRecord | undefined> {
  const unusable: string[] = [];
  const found = await createFolderFinder(daemon, undefined, (project, why) => unusable.push(cannotOpen(project, why)))(sent, 'same-project');
  if (found?.inside === '') return found.project;
  if (sent.inRepository !== undefined && unusable.length > 0) throw new Error(unusable.join('; '));
  return undefined;
}

/** The session with its agents and theirs, each after the one that started it. A chat forked from one of them is a chat of its own. */
export function handoffTree(sessions: readonly SessionRecord[], rootId: string, maxDepth = Infinity): SessionRecord[] {
  const startedBy = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    if (!s.agent || s.parentSessionId === undefined || s.id === rootId) continue;
    const others = startedBy.get(s.parentSessionId);
    if (others) others.push(s);
    else startedBy.set(s.parentSessionId, [s]);
  }
  let above = sessions.filter((s) => s.id === rootId);
  const tree = [...above];
  for (let depth = 1; depth <= maxDepth && above.length > 0; depth += 1) {
    above = above.flatMap((s) => startedBy.get(s.id) ?? []);
    tree.push(...above);
  }
  return tree;
}

export interface RepositoryHere {
  readonly key: string;
  /** Its Git folder, which all of its worktrees share. */
  readonly dir: string;
  readonly worktrees: readonly HandoffWorktreeSource[];
  /** The projects whose folders are in it. */
  readonly projects: readonly string[];
}

/** The folders the sessions of a chat work in, before anything of them is packed. */
export interface DescribedFolders {
  readonly projects: HandoffFolders['projects'];
  readonly sessions: HandoffFolders['sessions'];
  /** Empty when files don't go along. */
  readonly repositories: readonly RepositoryHere[];
  readonly warnings: readonly string[];
}

/** The tops of the worktrees that were packed. */
export function topsOfPacked({ repositories }: DescribedFolders, packed: ReadonlyMap<string, PackedHandoffRepository>): string[] {
  const ids = new Set([...packed.values()].flatMap(({ worktrees }) => worktrees.map(({ id }) => id)));
  return repositories.flatMap(({ worktrees }) => worktrees.filter(({ id }) => ids.has(id)).map(({ worktree }) => worktree));
}

/** Without the checkpoints that don't travel. */
export function withPacked<T>(
  { projects, sessions, repositories }: DescribedFolders,
  packed: ReadonlyMap<string, PackedHandoffRepository>,
  sent: Readonly<Record<string, T>>,
): Omit<HandoffFolders, 'repositories'> & { repositories: Record<string, T> } {
  const worktrees: HandoffFolders['worktrees'] = {};
  const travelling = new Set<string>();
  for (const { key, worktrees: sources } of repositories) {
    for (const { id, headSha, filesSha, stagedSha, checkpointIds } of packed.get(key)?.worktrees ?? []) {
      worktrees[id] = { repository: key, filesSha, ...(headSha ? { headSha } : {}), ...(stagedSha ? { stagedSha } : {}) };
      const kept = new Set(checkpointIds);
      for (const checkpoint of sources.find((w) => w.id === id)?.checkpoints ?? []) if (kept.has(checkpoint.id)) travelling.add(`${id} ${checkpoint.commitSha}`);
    }
  }
  return {
    projects,
    worktrees,
    repositories: { ...sent },
    sessions: Object.fromEntries(Object.entries(sessions).map(([id, session]) => [id, {
      ...session,
      checkpoints: session.checkpoints.filter(({ place, commitSha }) => travelling.has(`${place.worktree ?? ''} ${commitSha}`)),
    }])),
  };
}

/** Folders that never travel, wherever they are. */
export const staysBehind = (daemon: Pick<DaemonContext, 'dataDir'>): readonly string[] => [daemon.dataDir, join(homedir(), '.goodvibes')];

export async function describeHandoffFolders(
  daemon: DaemonContext,
  sessions: readonly SessionRecord[],
  opts: { readonly includeGit: boolean },
): Promise<DescribedFolders> {
  const c = containment(daemon);
  const allProjects = daemon.sink.allProjects();
  const allSessions = daemon.sink.listSessions();
  const warnings = new Set<string>();

  const projects = new Map<string, { readonly key: string; readonly about: HandoffProject }>();
  const projectAt = async (folder: string, project: ProjectRecord | undefined): Promise<string> => {
    const at = real(folder);
    const known = projects.get(at);
    if (known) return known.key;
    const about = await describeProject(folder, project, c);
    const entry = projects.get(at) ?? { key: `p${projects.size}`, about };
    projects.set(at, entry);
    return entry.key;
  };

  interface Worktree { readonly key: string; readonly top: string; readonly checkpoints: { id: string; commitSha: string }[] }
  const worktrees = new Map<string, Worktree>();
  const placeAt = async (folder: string, owner: string, project: ProjectRecord | undefined): Promise<HandoffPlace> => {
    const place = { project: await projectAt(owner, project), inside: below(real(owner), real(folder)) ?? '' };
    if (!opts.includeGit) return place;
    let why = '';
    const root = await findGitRepoRoot(folder, c).catch((err: unknown) => {
      why = ` ${err instanceof Error ? err.message : String(err)}`;
      return null;
    });
    if (!root) {
      const name = project?.name ?? (basename(folder) || folder);
      warnings.add(`"${name}" is not a Git repository${why && ' that can be used'}, so its files do not go along: the chat works with the ones on the computer where it goes on.${why}`);
      return place;
    }
    const top = real(root);
    const worktree = worktrees.get(top) ?? { key: `w${worktrees.size}`, top, checkpoints: [] };
    worktrees.set(top, worktree);
    return { ...place, worktree: worktree.key, inWorktree: below(top, real(folder)) ?? '' };
  };

  const placed: HandoffFolders['sessions'] = {};
  for (const session of sessions) {
    const project = allProjects.find((p) => p.id === session.projectId);
    if (!project) throw new Error(`The project of the chat "${session.title}" is not there any more.`);
    // An agent's worktree may be gone once its work is taken over.
    const folder = session.worktreePath && existsSync(session.worktreePath) ? session.worktreePath : project.path;
    const place = await placeAt(folder, project.path, project);
    const attached: HandoffFolders['sessions'][string]['attached'] = [];
    for (const root of daemon.sink.listSessionWorkspaces(session.id)) {
      if (root.role === 'primary') continue;
      const owner = allProjects.find((p) => p.id === root.projectId && below(real(p.path), real(root.path)) !== undefined)
        ?? projectOfFolder(root.path, allProjects, allSessions);
      const at = root.worktreePath && existsSync(root.worktreePath) ? root.worktreePath : root.path;
      const own = await placeAt(at, owner?.path ?? root.path, owner);
      attached.push({
        place: { ...own, inside: below(real(owner?.path ?? root.path), real(root.path)) ?? '' },
        ...(root.readOnly !== undefined ? { readOnly: root.readOnly } : {}),
      });
    }
    const checkpoints: HandoffFolders['sessions'][string]['checkpoints'] = [];
    if (opts.includeGit) {
      const own = [place, ...attached.map((a) => a.place)];
      for (const cp of daemon.sink.listCheckpoints(session.id)) {
        const holding = cp.repoPath
          ? own.find((p) => [...worktrees.values()].some((w) => w.key === p.worktree && below(w.top, real(cp.repoPath!)) !== undefined))
          : place;
        const worktree = [...worktrees.values()].find((w) => w.key === (holding ?? place).worktree);
        if (!worktree || !ShaSchema.safeParse(cp.commitSha).success) continue;
        worktree.checkpoints.push({ id: `${session.id} ${cp.id}`, commitSha: cp.commitSha });
        const inWorktree = holding && cp.repoPath ? below(worktree.top, real(cp.repoPath)) : undefined;
        checkpoints.push({
          place: { ...(holding ?? place), ...(inWorktree !== undefined ? { inWorktree } : {}) },
          commitSha: cp.commitSha,
          label: cp.label,
          ...(cp.turnId ? { turnId: cp.turnId } : {}),
          ...(cp.messageId ? { messageId: cp.messageId } : {}),
          ...(cp.groupId ? { groupId: cp.groupId } : {}),
          ...(isKeptByHand(cp) ? { keptByHand: true } : {}),
          createdAt: cp.createdAt,
        });
      }
    }
    placed[session.id] = { place, attached, checkpoints };
  }

  const usedBy = new Map<string, Set<string>>();
  for (const { place, attached } of Object.values(placed)) {
    for (const { worktree, project } of [place, ...attached.map((a) => a.place)]) {
      if (worktree !== undefined) usedBy.set(worktree, (usedBy.get(worktree) ?? new Set()).add(project));
    }
  }
  const repositories = new Map<string, { readonly key: string; readonly dir: string; readonly worktrees: HandoffWorktreeSource[]; projects: string[] }>();
  for (const { key, top, checkpoints } of worktrees.values()) {
    const shared = await execHardenedGit(top, ['rev-parse', '--path-format=absolute', '--git-common-dir'], c);
    const dir = shared.ok ? real(shared.stdout.trim()) : top;
    const repository = repositories.get(dir) ?? { key: `r${repositories.size}`, dir, worktrees: [], projects: [] };
    repositories.set(dir, repository);
    repository.worktrees.push({ id: key, worktree: top, checkpoints });
    repository.projects = [...new Set([...repository.projects, ...usedBy.get(key) ?? []])];
  }

  return {
    projects: Object.fromEntries([...projects.values()].map(({ key, about }) => [key, about])),
    sessions: placed,
    repositories: [...repositories.values()],
    warnings: [...warnings],
  };
}

interface LocalFolder extends FolderHere {
  readonly project?: ProjectRecord | undefined;
  readonly path: string;
  /** From `path` to the folder that was looked for, when a project holds it. */
  readonly inside: string;
}

/** Without admin rights, a caller has only folders of the projects used that it may see, as with `session.workspace.attach`. */
const isConfinedToProjects = (caller: AuthPrincipal | undefined): boolean => caller !== undefined && !isAdminPrincipal(caller);

/** Whether a folder is in a project, wherever links in between lead. */
function isInProject(project: ProjectRecord | undefined, folder: string): boolean {
  try {
    return project !== undefined && assertWithinWorkspace(project.path, folder) !== '';
  } catch {
    return false;
  }
}

/** Finds the folders that came from another computer among the projects and folders of this one. */
function createFolderFinder(
  daemon: Pick<DaemonContext, 'sink' | 'policy'>,
  caller: AuthPrincipal | undefined,
  onUnusable?: (project: ProjectRecord, why: string) => void,
): (sent: HandoffProject, wanted: 'folder' | 'project' | 'same-project') => Promise<LocalFolder | undefined> {
  const c = containment(daemon);
  const isConfined = isConfinedToProjects(caller);
  const projects = daemon.sink.listProjects().filter((p) => isPrincipalAllowedProject(caller, p.id) && existsSync(p.path));
  const lastUsed = new Map<string, number>();
  for (const s of daemon.sink.listSessions()) lastUsed.set(s.projectId, Math.max(s.updatedAt, lastUsed.get(s.projectId) ?? 0));
  const looked = new Map<string, Promise<FolderHere>>();
  const look = (path: string): Promise<FolderHere> => {
    const pending = looked.get(path) ?? lookAt(path, c);
    looked.set(path, pending);
    return pending;
  };
  const inHomeOf = (path: string): string | undefined => below(real(homedir()), real(path));

  /** Whether both are the same repository; undefined when nothing says so either way. */
  const sameRepository = async (sent: HandoffProject, here: FolderHere): Promise<boolean | undefined> => {
    if (!here.repoRoot || sent.inRepository === undefined) return undefined;
    const sentRemotes = sent.remotes ?? [];
    if (sentRemotes.some((at) => here.remotes.includes(at))) return true;
    const hostedElsewhere = sentRemotes.length > 0 && here.remotes.length > 0;
    for (const sha of sent.firstCommits ?? []) {
      if ((await execHardenedGit(here.repoRoot, ['cat-file', '-e', `${sha}^{commit}`], c)).ok) {
        // Repositories made from the same template share their first commit.
        return hostedElsewhere ? undefined : true;
      }
    }
    if (hostedElsewhere) return false;
    const comparable = Boolean(sent.firstCommits?.length)
      && (await execHardenedGit(here.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok;
    return comparable ? false : undefined;
  };

  return async (sent, wanted) => {
    const known = projects.find((p) => p.id === sent.id);
    if (known) return { ...await look(known.path), project: known, path: known.path, inside: '' };
    const found: { readonly at: LocalFolder; readonly rank: number }[] = [];
    for (const project of projects) {
      const here = await look(project.path);
      if (here.unusable) onUnusable?.(project, here.unusable);
      const same = await sameRepository(sent, here);
      if (same === false) continue;
      const sameName = project.name === sent.name;
      const sameHome = sent.inHome !== undefined && inHomeOf(project.path) === sent.inHome;
      const samePlace = sent.inHome === undefined ? real(project.path) === sent.path : sameHome;
      const at: LocalFolder = { ...here, project, path: project.path, inside: '' };
      if (same) {
        const inside = below(`/${here.inRepository}`, `/${sent.inRepository}`);
        if (inside === undefined || (isConfined && !isInProject(project, join(project.path, inside)))) continue;
        const sameOrigin = here.remotes.length > 0 && here.remotes[0] === sent.remotes?.[0];
        // The project itself before one that holds it, the same origin before a fork, then what it is called and where it lies.
        const rank = 1_000 - inside.length + (inside === '' ? 5_000 : 0) + (sameOrigin ? 2_000 : 0) + (sameHome ? 200 : 0) + (sameName ? 100 : 0);
        found.push({ at: { ...at, inside }, rank: 10_000 + rank });
      } else if (wanted === 'same-project') {
        if (samePlace && sent.inRepository === undefined && !here.repoRoot) found.push({ at, rank: 2 });
      } else if (sameHome || sameName) {
        found.push({ at, rank: sameHome ? 2 : 1 });
      }
    }
    found.sort((a, b) => b.rank - a.rank || (lastUsed.get(b.at.project!.id) ?? 0) - (lastUsed.get(a.at.project!.id) ?? 0));
    const best = found[0];
    // A name alone says nothing when two projects have it.
    if (best && !(best.rank === 1 && found[1]?.rank === 1)) return best.at;
    if (wanted !== 'folder' || !sent.inHome) return undefined;
    const path = join(homedir(), sent.inHome);
    const holding = isConfined ? projects.find((project) => isInProject(project, path)) : undefined;
    if ((isConfined && !holding) || !existsSync(path) || !statSync(path).isDirectory()) return undefined;
    const here = await look(path);
    if (await sameRepository(sent, here) === false) return undefined;
    return holding
      ? { ...here, project: holding, path: holding.path, inside: relative(real(holding.path), real(path)) }
      : { ...here, path: validateWorkspacePath(path), inside: '' };
  };
}

/** What is being made for a session that arrives, kept until the session is there. */
const ARRIVING_KEY = 'handoff.arriving';
interface ArrivingWorktree {
  readonly repoRoot: string;
  readonly slug: string;
}

function setArriving(daemon: DaemonContext, change: (arriving: readonly ArrivingWorktree[]) => readonly ArrivingWorktree[]): void {
  if (daemon.sink.isClosed()) return;
  const arriving = change(daemon.sink.getSetting<readonly ArrivingWorktree[]>(ARRIVING_KEY, []));
  if (arriving.length > 0) daemon.sink.setSetting(ARRIVING_KEY, arriving);
  else daemon.sink.deleteSetting(ARRIVING_KEY);
}

const worktreeFolder = (daemon: DaemonContext, slug: string): string => join(daemon.dataDir, 'worktrees', `handoff-${slug}`);

async function dropArriving(daemon: DaemonContext, { repoRoot, slug }: ArrivingWorktree): Promise<void> {
  const c = containment(daemon);
  const worktree = worktreeFolder(daemon, slug);
  const branchName = `gv/handoff-${slug}`;
  if (existsSync(worktree)) {
    await removeManagedWorktree(repoRoot, worktree, { ...c, force: true, deleteBranch: true, branchName }).catch(async () => {
      // Cut off while Git was making it: it is locked still, and nothing says yet whose it is.
      await removeWorktree(repoRoot, worktree, true, { ...c, evenLocked: true }).catch(() => {});
      await removeTree(worktree);
    });
  }
  // Git that is stopped while it makes the folder takes the folder away again, but not the branch.
  await execHardenedGit(repoRoot, ['branch', '-D', branchName], c).catch(() => {});
  const refs = await execHardenedGit(repoRoot, ['for-each-ref', '--format=%(refname)', `refs/goodvibes/handoff/${slug}/`], c).catch(() => undefined);
  await setCommitNames(repoRoot, refs?.ok ? refs.stdout.split('\n').flatMap((name) => (name ? [[name, undefined] as const] : [])) : [], c).catch(() => {});
}

/** Removes these, except for those that are in use. What can't be deleted now stays on the list for the next start. */
async function dropEach(daemon: DaemonContext, arrivals: readonly ArrivingWorktree[], isUsed: (arriving: ArrivingWorktree) => boolean = () => false): Promise<void> {
  for (const arriving of arrivals) {
    try {
      if (!isUsed(arriving)) await dropArriving(daemon, arriving);
      setArriving(daemon, (all) => all.filter(({ slug }) => slug !== arriving.slug));
    } catch (err) {
      logProblem('What was made for a chat that did not arrive could not be deleted', err, daemon.dataDir);
    }
  }
}

/** Removes what was made for sessions that never arrived because GoodVibes ended in the middle. */
export async function dropCutOffArrivals(daemon: DaemonContext): Promise<void> {
  const cutOff = daemon.sink.getSetting<readonly ArrivingWorktree[]>(ARRIVING_KEY, []);
  if (cutOff.length === 0) return;
  const used = daemon.sink.listSessions().flatMap((s) => [
    ...(s.worktreePath ? [real(s.worktreePath)] : []),
    ...daemon.sink.listSessionWorkspaces(s.id).flatMap((root) => (root.worktreePath ? [real(root.worktreePath)] : [])),
  ]);
  await dropEach(daemon, cutOff, ({ slug }) => {
    const folder = real(worktreeFolder(daemon, slug));
    return used.some((path) => below(folder, path) !== undefined);
  });
}

export interface ArrivedPlace {
  readonly projectId?: string | undefined;
  /** The folder of the user's own it belongs to. */
  readonly path: string;
  /** Where the work goes on when that is another folder. */
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly repoRoot: string | null;
}

export interface ArrivedHandoffFolders {
  /** Where something that was at `place` there is here. Undefined for a folder that isn't used here, which `warnings` name. */
  readonly at: (place: HandoffPlace) => ArrivedPlace | undefined;
  readonly warnings: readonly string[];
  /** The sessions are there: what was made is theirs, whatever happens next. */
  readonly arrived: () => void;
  /** Removes what only served to get the files here. */
  readonly settle: () => Promise<void>;
  /** Takes back everything that was made. */
  readonly undo: () => Promise<void>;
}

/** For both sides: what is sent of the history begins after commits the other computer doesn't have. */
export const lacksCommits = (project: string): Error => new Error(
  `"${project}" on the other computer lacks commits this chat is based on, and not all of its history could be sent along. Fetch them there, then move the chat again.`,
);

/** The same for a file that a person takes in. */
const fileLacksCommits = (project: string): Error => new Error(
  `"${project}" lacks commits this chat is based on, and the file doesn't have them either. Fetch them, then take in the file again.`,
);

/** The same whether the folder isn't there at all or may not be used, so that nobody can find out in this way what is there. */
const notAttached = (folder: string, isFromFile: boolean): string => (isFromFile
  ? `"${folder}" is not attached. This device has no administrator rights, so it can use only folders of projects that are open in GoodVibes here.`
  : `"${folder}" is not attached on the computer the chat moved to. The access used for the move has no administrator rights, so it can use only folders of projects that are open there. If the chat needs the folder, attach it there.`);

const leadsOut = (folder: string): string =>
  `"${folder}" leads out of its project, and work outside of it needs administrator rights. The chat works in the project's own folder instead.`;

/**
 * Where the folders that are asked for are here. An error names those that aren't, except when the caller could only have
 * folders of projects: then the attached ones among them are left out.
 */
async function foldersHere(
  daemon: DaemonContext,
  { projects, sessionProjects, rootProject }: Pick<Prepare, 'projects' | 'sessionProjects' | 'rootProject'>,
  opts: {
    /** The project picked for the session itself. */
    readonly picked?: ProjectRecord | undefined;
    readonly caller: AuthPrincipal | undefined;
    readonly isFromFile?: boolean | undefined;
  },
): Promise<ReadonlyMap<string, LocalFolder>> {
  const find = createFolderFinder(daemon, opts.caller);
  const local = new Map<string, LocalFolder>();
  const missing: string[] = [];
  for (const [key, project] of Object.entries(projects)) {
    const isSessions = sessionProjects.includes(key);
    const at = key === rootProject && opts.picked
      ? { ...await lookAt(opts.picked.path, containment(daemon)), project: opts.picked, path: opts.picked.path, inside: '' }
      : await find(project, isSessions ? 'project' : 'folder');
    if (at) local.set(key, at);
    else if (isSessions || key === rootProject || !isConfinedToProjects(opts.caller)) missing.push(`"${project.name}"`);
  }
  if (missing.length > 0) {
    const [names, theirs] = [missing.join(' or '), missing.length === 1 ? 'its folder' : 'their folders'];
    throw new Error(opts.isFromFile
      ? `There is no project ${names} here. Open ${theirs} in GoodVibes, then take in the file again.`
      : `The other computer has no project ${names}. Open ${theirs} in GoodVibes there, then move the chat again.`);
  }
  return local;
}

/** What of a chat that is to come is here already. */
export async function prepareForChat(
  daemon: DaemonContext,
  asked: Prepare,
  opts: { readonly picked?: ProjectRecord | undefined; readonly caller: AuthPrincipal | undefined },
): Promise<Prepared> {
  const local = await foldersHere(daemon, asked, opts);
  const repositories: Prepared['repositories'] = {};
  for (const [key, { projects, commits }] of Object.entries(asked.repositories)) {
    const roots = new Set(projects.flatMap((project) => local.get(project)?.repoRoot ?? []));
    if (roots.size === 0) continue;
    let known: readonly string[] | undefined = commits;
    // It can be more than one here. Then each of them needs all that one lacks.
    for (const root of roots) known &&= await commitsHere(root, known, containment(daemon));
    repositories[key] = known ? { commits: [...known] } : {};
  }
  return { repositories };
}

/** Finds the folders of the sessions here and makes a worktree for each one whose files came along. */
export async function arriveHandoffFolders(
  daemon: DaemonContext,
  sent: HandoffFolders,
  opts: {
    readonly handoffId: string;
    readonly rootSessionId: string;
    /** The project picked for the session itself. */
    readonly rootProject?: ProjectRecord | undefined;
    readonly caller: AuthPrincipal | undefined;
    /** Where the files that came along are. */
    readonly fileOf: (sha256: string) => string;
    /** A person here takes in a file, and no other computer waits for an answer. */
    readonly isFromFile: boolean;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArrivedHandoffFolders> {
  const { isFromFile } = opts;
  const c = { ...containment(daemon), signal: opts.signal };
  const rootPlace = sent.sessions[opts.rootSessionId]?.place;
  if (!rootPlace) throw new Error('The chat that was sent has no folder.');
  const local = await foldersHere(daemon, {
    projects: sent.projects,
    sessionProjects: Object.values(sent.sessions).map((s) => s.place.project),
    rootProject: rootPlace.project,
  }, { picked: opts.rootProject, caller: opts.caller, isFromFile });

  const isConfined = isConfinedToProjects(opts.caller);
  const pathOf = (here: LocalFolder, { inside }: HandoffPlace): string => join(here.path, here.inside, inside);
  /** Whether it is here, and the caller can have it used. */
  const isOpen = (place: HandoffPlace): boolean => {
    const here = local.get(place.project);
    return here !== undefined && (!isConfined || isInProject(here.project, pathOf(here, place)));
  };
  const nameOf = ({ project, inside }: HandoffPlace): string => join(sent.projects[project]?.name ?? '', inside);

  const warnings = new Set<string>();
  for (const { place, attached } of Object.values(sent.sessions)) {
    if (!isOpen(place)) warnings.add(leadsOut(nameOf(place)));
    for (const one of attached) if (!isOpen(one.place)) warnings.add(notAttached(nameOf(one.place), isFromFile));
  }
  /** The names the bundles brought along, by repository. */
  const refs = new Map<string, string[]>();
  const made = new Map<string, { readonly worktreePath: string; readonly branchName: string }>();
  const madeKey = (worktree: string, repoRoot: string): string => `${worktree} ${repoRoot}`;
  const making: ArrivingWorktree[] = [];
  const isMine = ({ slug }: ArrivingWorktree): boolean => making.some((own) => own.slug === slug);
  const undo = async (): Promise<void> => {
    await dropEach(daemon, [...making].reverse());
    made.clear();
  };

  const places = Object.values(sent.sessions).flatMap((s) => [s.place, ...s.attached.map((a) => a.place).filter(isOpen)]);
  const imported = new Set<string>();
  try {
    for (const place of places) {
      if (!place.worktree) continue;
      const here = local.get(place.project);
      if (!here) throw new Error('The chat did not arrive as a whole.');
      if (!here.repoRoot) {
        const { name } = sent.projects[place.project]!;
        warnings.add(isFromFile
          ? `"${name}" is not a Git repository here, so its files were not taken in: the chat works with the ones on this computer.`
          : `"${name}" is not a Git repository on the computer the chat moved to, so its files did not travel: the chat works with the ones on that computer.`);
        continue;
      }
      const worktree = sent.worktrees[place.worktree];
      const repository = worktree && sent.repositories[worktree.repository];
      if (!worktree || !repository) throw new Error('The files of the chat did not arrive as a whole.');
      if (made.has(madeKey(place.worktree, here.repoRoot))) continue;
      const slug = sanitizeHandoffSlug(`${opts.handoffId.slice(0, 30)}-${made.size}-${randomBytes(3).toString('hex')}`);
      making.push({ repoRoot: here.repoRoot, slug });
      setArriving(daemon, (all) => [...all, making.at(-1)!]);
      if (!imported.has(madeKey(worktree.repository, here.repoRoot))) {
        for (const { sha256 } of repository.bundles) {
          const { refs: arrived } = await importGitBundle(here.repoRoot, opts.fileOf(sha256), slug, { ...c, expectedSha256: sha256 }).catch((err: unknown) => {
            throw err instanceof MissingCommitsError ? (isFromFile ? fileLacksCommits : lacksCommits)(sent.projects[place.project]!.name) : err;
          });
          refs.set(here.repoRoot, [...refs.get(here.repoRoot) ?? [], ...arrived.map(({ targetRef }) => targetRef)]);
        }
        imported.add(madeKey(worktree.repository, here.repoRoot));
      }
      const arrived = await materializeHandoffWorktree({
        ...c,
        repoRoot: here.repoRoot,
        dataDir: daemon.dataDir,
        handoffId: slug,
        headSha: worktree.headSha,
        filesSha: worktree.filesSha,
        stagedSha: worktree.stagedSha,
      });
      made.set(madeKey(place.worktree, here.repoRoot), arrived);
      if (!worktree.headSha) warnings.add(`"${sent.projects[place.project]!.name}" has no commit yet, so its files arrived as a first one.`);
    }
  } catch (err) {
    await undo();
    throw err;
  }

  return {
    at: (place) => {
      const here = local.get(place.project);
      if (!here || !isOpen(place)) return undefined;
      const project = { ...(here.project ? { projectId: here.project.id } : {}), repoRoot: here.repoRoot };
      const path = pathOf(here, place);
      const worktree = place.worktree && here.repoRoot ? made.get(madeKey(place.worktree, here.repoRoot)) : undefined;
      if (worktree) {
        // Git keeps no empty folders, and the project's may be one.
        const worktreePath = place.inWorktree ? folderInWorktree(worktree.worktreePath, place.inWorktree) : worktree.worktreePath;
        return { ...project, path, worktreePath, branchName: worktree.branchName };
      }
      return { ...project, path, ...(path !== resolve(here.path) && existsSync(path) ? { worktreePath: path } : {}) };
    },
    warnings: [...warnings],
    arrived: () => setArriving(daemon, (all) => all.filter((arriving) => !isMine(arriving))),
    settle: async () => {
      for (const [repoRoot, names] of refs) {
        await setCommitNames(repoRoot, names.map((name) => [name, undefined] as const), containment(daemon)).catch(() => {});
      }
    },
    undo,
  };
}
