import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { parse, resolve, sep } from 'node:path';
import { FOLDER_WITHOUT_PROJECT, RefusedError, type ProjectRecord, type ProjectResolver, type SessionRecord } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import type { DaemonContext } from './daemon-context.ts';

/** The longest of these folders that is `inside` or holds it. */
function nearestAbove<T>(inside: string, entries: readonly T[], folderOf: (entry: T) => string | undefined): T | undefined {
  let best: T | undefined;
  let bestLength = -1;
  for (const entry of entries) {
    const folder = folderOf(entry);
    if (!folder || folder.length <= bestLength) continue;
    if (inside === folder || inside.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)) {
      best = entry;
      bestLength = folder.length;
    }
  }
  return best;
}

/** The project a folder belongs to: the nearest project folder above it, or the project of the session working in that worktree. */
export function projectOfFolder(
  folder: string,
  projects: readonly ProjectRecord[],
  sessions: readonly SessionRecord[],
): ProjectRecord | undefined {
  const written = resolve(folder.trim());
  const direct = nearestAbove(written, projects, (p) => resolve(p.path));
  if (direct) return direct;
  const real = resolvePathThroughSymlinks(written) || written;
  const behindLinks = nearestAbove(real, projects, (p) => resolvePathThroughSymlinks(resolve(p.path)) || undefined);
  return behindLinks ?? projectOfWorktree(folder, projects, sessions);
}

/** The project of the session that works in this worktree. */
function projectOfWorktree(folder: string, projects: readonly ProjectRecord[], sessions: readonly SessionRecord[]): ProjectRecord | undefined {
  const written = resolve(folder.trim());
  const real = resolvePathThroughSymlinks(written) || written;
  const session = nearestAbove(written, sessions, (s) => (s.worktreePath ? resolve(s.worktreePath) : undefined))
    ?? nearestAbove(real, sessions, (s) => (s.worktreePath ? resolvePathThroughSymlinks(resolve(s.worktreePath)) : undefined));
  return session ? projects.find((p) => p.id === session.projectId) : undefined;
}

export const realFolder = (folder: string): string => resolvePathThroughSymlinks(resolve(folder)) || resolve(folder);

export const isSameFolder = (a: string, b: string): boolean => realFolder(a) === realFolder(b);

const MAY_NOT = new Set(['EACCES', 'EPERM', 'EROFS']);
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? '';

/**
 * For a project that is added. A folder that isn't there is only made when that was asked for (`isMade`): a mistyped name
 * would become a folder of its own with the first file that is written in it.
 */
export function assertProjectFolder(path: string, isMade: boolean): void {
  try {
    if (statSync(path).isDirectory()) return;
  } catch (err) {
    if (MAY_NOT.has(codeOf(err))) throw new Error(`GoodVibes may not look into ${path}. Give your user access to it, then try again.`);
    if (!['ENOENT', 'ENOTDIR'].includes(codeOf(err))) throw err;
    if (!isMade) throw new RefusedError('NO_FOLDER', `There is no folder ${path}.`);
    try {
      // A link can lead to where there is nothing yet.
      mkdirSync(realFolder(path), { recursive: true });
      return;
    } catch (reason) {
      if (MAY_NOT.has(codeOf(reason))) throw new Error(`GoodVibes may not make the folder ${path}. Make it yourself, or choose another one.`);
      if (!['ENOTDIR', 'EEXIST'].includes(codeOf(reason))) throw reason;
      throw new Error(`The folder ${path} can't be made, because a part of this path is a file.`);
    }
  }
  throw new Error(`${path} is a file. A project needs a folder.`);
}

/** For a choice nobody made. One that the user took off the list is only chosen when there is no other. */
export function projectsToPickFrom(projects: readonly ProjectRecord[]): readonly ProjectRecord[] {
  const listed = projects.filter(({ offList }) => !offList);
  return listed.length > 0 ? listed : projects;
}

/**
 * The project for work that is started in a folder: the nearest one above it. The home folder and the root hold everything
 * a user has: a project there is only for work that is started in that very folder, and so is one the user took off the list.
 */
export function projectToStartIn(
  folder: string,
  sink: { readonly listProjects: () => readonly ProjectRecord[]; readonly listSessions: () => readonly SessionRecord[] },
): ProjectRecord | undefined {
  const here = realFolder(folder.trim());
  const home = realFolder(homedir());
  const projects = sink.listProjects().filter(({ path }) => {
    const real = realFolder(path);
    return real === here || (real !== home && real !== parse(real).root);
  });
  return projectOfFolder(folder, projects.filter(({ path, offList }) => !offList || realFolder(path) === here), [])
    ?? projectOfWorktree(folder, projects, sink.listSessions());
}

/**
 * The folder of the project a session belongs to. A helper and a session in a worktree work in another
 * folder and still belong to the project.
 */
export function projectFolderOf(sink: EventSink, sessionId: string): string | undefined {
  if (sink.isClosed()) return undefined;
  return sink.db
    .query<{ path: string }, [string]>('SELECT p.path FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?')
    .get(sessionId)?.path;
}

/** The project folder that is meant with a folder the user works in: a worktree belongs to the project of its session. */
export function projectFolderFor(sink: EventSink, folder: string): string {
  const project = sink.db
    .query<{ path: string }, [string, string]>(`
      SELECT p.path FROM projects p WHERE p.path = ?
      UNION ALL
      SELECT p.path FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.worktree_path = ?
      LIMIT 1
    `)
    .get(folder, folder);
  if (project) return project.path;
  const real = resolvePathThroughSymlinks(folder);
  return sink.listProjects().find((p) => resolvePathThroughSymlinks(p.path) === real)?.path ?? folder;
}

/** Finds the skills of the projects again, after one was added. */
export function discoverProjectSkills({ live, sink, dataDir }: Pick<DaemonContext, 'live' | 'sink' | 'dataDir'>): void {
  if (!live.skillsRegistry) return;
  try {
    const projectRoots = [...new Set(sink.listProjects().map((project) => resolve(project.path)))].sort((a, b) => a.localeCompare(b));
    live.skillsRegistry.autoDiscover({ projectRoots, dataDir });
  } catch {
    // The project is there without its skills.
  }
}

/** Says which project a workflow, schedule, trigger, watcher or CI watch belongs to when it is made or started. */
export function createProjectResolver(deps: {
  readonly listProjects: () => readonly ProjectRecord[];
  readonly listSessions: () => readonly SessionRecord[];
  readonly getSession: (sessionId: string) => SessionRecord | null | undefined;
  readonly resolveTargetProject: (
    projectId: string | undefined,
    contextLabel: string,
    hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
  ) => ProjectRecord;
}): ProjectResolver {
  return (from) => {
    if (from.projectId) return deps.resolveTargetProject(from.projectId, 'start work').id;
    const session = from.sessionId ? deps.getSession(from.sessionId) : undefined;
    if (from.cwd && !session && !projectToStartIn(from.cwd, deps)) {
      throw new Error(`The folder ${from.cwd} ${FOLDER_WITHOUT_PROJECT}`);
    }
    try {
      return deps.resolveTargetProject(undefined, 'find the project', { sessionId: from.sessionId, cwd: from.cwd }).id;
    } catch {
      return undefined;
    }
  };
}
