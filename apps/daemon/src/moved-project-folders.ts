/**
 * Where the folders led that the user has added: projects, folders attached to a chat, and the folder a chat works in
 * when it isn't that of its project. Kept over restarts, as a command can change a link while the service is stopped.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { SessionRecord } from '@goodvibes/contracts';
import { onceAfterImport, type EventSink } from '@goodvibes/kernel';
import { assertWithinWorkspace, isPathAtOrInside, resolvePathThroughSymlinks, useProjectPlaces } from '@goodvibes/sandbox';
import type { DaemonContext } from './daemon-context.ts';

export const PROJECT_PLACES_SETTING = 'projects.places';

/** The project's folder in a worktree. One that is not in the last commit yet is missing there, so it is made. */
export function folderInWorktree(worktree: string, projectFolder: string): string {
  // The commit can have a link there that leads out of the worktree.
  mkdirSync(assertWithinWorkspace(worktree, projectFolder), { recursive: true });
  return join(worktree, projectFolder);
}

/**
 * Says once in a chat that the folder it works in is gone, and where another one is chosen: what the agent does there fails,
 * which stands only in the steps of a reply. The folder of the assistant is GoodVibes' own, so that one is made again.
 */
export function sayWhenFolderIsGone({ engine, sink }: Pick<DaemonContext, 'engine' | 'sink'>, session: SessionRecord, folder: string): void {
  if (existsSync(folder)) return;
  if (session.assistant) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return;
  }
  const project = sink.getProject(session.projectId)?.path;
  const isProjectGone = project !== undefined && !existsSync(project);
  const gone = isProjectGone ? project : folder;
  engine.addNote({
    sessionId: engine.userSessionOf(session.id),
    id: `no_folder_${createHash('sha256').update(gone).digest('hex').slice(0, 24)}`,
    tone: 'error',
    text: isProjectGone
      ? `The folder of this project isn't there: ${gone}. If you moved or renamed it, add the new one with + at Projects in the web app, or open the terminal app in it, and then move this chat to that project. If it is on a drive, connect the drive. To begin again with an empty folder, add this one with + once more.`
      : `The folder this chat works in isn't there: ${gone}. Put it back, or go on in a new chat.`,
  });
}

/** Where a folder leads now. One that can't be followed leads nowhere else. */
function placeOf(folder: string): string {
  try {
    return resolvePathThroughSymlinks(folder);
  } catch {
    return folder;
  }
}

export class ProjectPlaces {
  private readonly led = new Map<string, string>();
  private readonly sink: EventSink;
  private readonly worktrees: string;
  private readonly giveBack: () => void;

  constructor(sink: EventSink, dataDir: string, isAgentContained: () => boolean) {
    this.sink = sink;
    this.worktrees = join(dataDir, 'worktrees');
    // Those of a backup are the ones of the computer it was made on.
    onceAfterImport(sink.db, 'project_places', () => { sink.deleteSetting(PROJECT_PLACES_SETTING); });
    const saved = new Map(Object.entries(sink.getSetting<Record<string, string>>(PROJECT_PLACES_SETTING, {})));
    for (const folder of this.foldersInUse()) this.led.set(folder, saved.get(folder) ?? placeOf(folder));
    if (this.led.size !== saved.size || [...this.led].some(([folder, place]) => saved.get(folder) !== place)) this.save();

    const unsubscribe = sink.subscribe(({ event }) => {
      if (event.type === 'project.upserted') this.note(event.project.path);
      else if ((event.type === 'session.created' || event.type === 'session.updated') && event.session.worktreePath) this.note(event.session.worktreePath);
    });
    const takeBack = useProjectPlaces({ led: this.led, worktrees: this.worktrees, isAgentContained });
    this.giveBack = () => { unsubscribe(); takeBack(); };
  }

  /** The user attaches a folder to write in. It is made when it isn't there yet, as one that is missing later counts as moved or renamed. */
  add(path: string): void {
    try {
      mkdirSync(placeOf(resolve(path)), { recursive: true });
    } catch {
      // It can't be made, and the chats in it say that it isn't there.
    }
    this.take(path);
  }

  /** The user adds a folder, or adds it again: what matters is where it leads now. */
  take(path: string): void {
    const folder = resolve(path);
    const before = this.led.get(folder);
    const now = placeOf(folder);
    if (before === now) return;
    this.led.set(folder, now);
    // The folders of chats in it have moved along with it.
    for (const [inner, place] of this.led) {
      if (before === undefined || inner === folder || !isPathAtOrInside(inner, folder) || !isPathAtOrInside(place, before)) continue;
      this.led.set(inner, join(now, relative(before, place)));
    }
    this.save();
  }

  /** The user goes on with a folder. If it was added before, it has to lead where it led then. */
  note(path: string): void {
    const folder = resolve(path);
    if (this.led.has(folder) || isPathAtOrInside(folder, this.worktrees)) return;
    this.led.set(folder, placeOf(folder));
    this.save();
  }

  /** Whether the user has added this folder, not one around it. */
  has(path: string): boolean {
    return this.led.has(resolve(path));
  }

  stop(): void {
    this.giveBack();
  }

  private save(): void {
    if (!this.sink.isClosed()) this.sink.setSetting(PROJECT_PLACES_SETTING, Object.fromEntries(this.led));
  }

  private foldersInUse(): ReadonlySet<string> {
    const rows = this.sink.db.query<{ path: string }, []>(`
      SELECT path FROM projects
      UNION SELECT path FROM session_workspaces
      UNION SELECT worktree_path FROM session_workspaces WHERE worktree_path IS NOT NULL
      UNION SELECT worktree_path FROM sessions WHERE worktree_path IS NOT NULL
    `).all();
    return new Set(rows.map(({ path }) => resolve(path)).filter((path) => !isPathAtOrInside(path, this.worktrees)));
  }
}
