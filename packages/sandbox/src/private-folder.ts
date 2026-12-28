import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { detectBubblewrapPath } from './backends.ts';
import { makePipe } from './held-folder.ts';
import { carryOverNewFiles } from './new-files.ts';
import { isPathStrictlyInside, isV4GoodVibesWorktreePath, listStandInRoots } from './paths.ts';
import { isProcessRunning, processName, serviceName } from './process-start.ts';
import { hasVariable, lookAt, readWithHolders, stillRunning, withChildren, type SeenProcess } from './processes.ts';
import { removeSessionFolder, removeWithContents, sessionFolder } from './session-folder.ts';
import { quote } from './shell.ts';
import { unrefTimer, untilSandboxIsKnown } from './spawn.ts';
import { COMMAND_ID, forgetMark, keepMark } from './started-program.ts';
import { LIVES, sandboxesLeftIn } from './stays-behind.ts';
import type { WrappedCommand } from './wrap.ts';

/** What runs in a sandbox for one run of Git sees the same `/tmp`: what `sessionFolder` makes under the path of its private folder. */
const temporaryPlace = (folder: string): [name: string, dataDir: string] => [join(basename(dirname(folder)), basename(folder)), dirname(dirname(folder))];
/** In the private folder: which process Git is, and in the second line the id that it was started with, as is all that it starts. */
const GIT_NOTE = 'git-process';
/** In there once something was started that sees the temporary folder, and that can leave something running. */
const USED_NOTE = 'used';

/** The folders of the runs of Git there are now, and the ones that are being deleted. */
const inUse = new Set<string>();
const removals = new Map<string, Promise<void>>();

let found: { readonly said: string; readonly folder: string } | undefined;

/** The real path of the folder where GoodVibes keeps its own data. One run of Git asks for it many times. */
function dataFolder(): string {
  const home = process.env['HOME']?.trim() || homedir();
  const said = [home, process.env['GOODVIBES_HOME'], process.env['GOODVIBES_DAEMON_HOME']].join('\0');
  if (found?.said === said) return found.folder;
  const place = listStandInRoots(home)[0];
  if (!place) throw new Error('the folder of GoodVibes was not found');
  const folder = dirname(place);
  // Where it isn't yet, it can still become a link.
  if (existsSync(folder)) found = { said, folder };
  return folder;
}

/** A path in the folder where GoodVibes keeps its own data. */
export const inDataFolder = (name: string): string => join(dataFolder(), name);

const WORK = 'git-work';
/** Where the folders that were left behind have been deleted already. */
const clearedWork = new Set<string>();

/**
 * A folder for files that GoodVibes and Git need while they work on a repository, such as an index that is not the
 * user's. Commands can write to nearly everything in the repository, its Git folder included, and put a link there under
 * any name; here they can't. The caller deletes it.
 */
export function makeWorkFolder(): string {
  const root = inDataFolder(WORK);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!clearedWork.has(root)) {
    clearedWork.add(root);
    for (const entry of readdirSync(root)) if (!isProcessRunning(entry)) void removeWithContents(join(root, entry)).catch(() => {});
  }
  return mkdtempSync(join(root, `${serviceName()}-`));
}

/** Whether a real path lies in such a folder. */
export const isInWorkFolder = (path: string): boolean => isPathStrictlyInside(path, inDataFolder(WORK));

/** Whether a real path lies in the folder of GoodVibes, where no command has any rights. The worktrees in there are for the commands. */
export const isOwnPlace = (path: string): boolean =>
  isInWorkFolder(path) || (isPathStrictlyInside(path, dataFolder()) && !isV4GoodVibesWorktreePath(path));

/** What a run of Git starts in a sandbox, and has to do about it once that has ended. */
export type SandboxOfGit = Pick<WrappedCommand, 'cmd' | 'sandboxedWithBwrap' | 'release' | 'keepFor'>;

/**
 * A folder for one run of Git. It is covered in every sandbox: what lies in it may run outside, so nothing in there may write to it.
 * A hook or a filter can leave something running, and that has its temporary files in here. So the folder is only deleted once
 * nothing of the run is there any more.
 */
export class PrivateFolder {
  readonly path: string;
  private readonly sandboxes: SandboxOfGit[] = [];
  private lives: number | undefined;

  /** Folders that were left behind are deleted from here on. */
  static async make(kind: 'commit-hooks' | 'git-filters'): Promise<PrivateFolder> {
    const root = inDataFolder(kind);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(root)) if (isAbandoned(root, entry)) remove(join(root, entry));
    await untilSandboxIsKnown();
    // Without Bubblewrap programs see the real `/tmp`: what the ones of an earlier run have there goes first.
    if (!detectBubblewrapPath()) await Promise.all(removals.values());
    return new PrivateFolder(root);
  }

  private constructor(root: string) {
    this.path = mkdtempSync(join(root, `${serviceName()}-`));
    inUse.add(this.path);
  }

  /** What stands in for the folder of a session, see `wrapContainedCommand`: with it, a program sees all that an agent's commands see. */
  makeSessionFolder(): string {
    const folder = sessionFolder(...temporaryPlace(this.path));
    if (!folder) throw new Error('no folder could be made for their temporary files');
    return folder;
  }

  /** A folder in it that Git may see or write to in its sandbox. What is beside it stays out of reach. */
  makeShared(name: string): string {
    const folder = join(this.path, name);
    mkdirSync(folder, { mode: 0o700 });
    return folder;
  }

  /** For `wrapContainedCommand`: where a sandbox of Bubblewrap is noted that goes on. It hears from the pipe in there when GoodVibes ends. */
  forThoseLeft(): string {
    if (this.lives === undefined && detectBubblewrapPath()) {
      const pipe = join(this.path, LIVES);
      makePipe(pipe);
      this.lives = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
    }
    return this.path;
  }

  /**
   * Takes over what is to be done once this sandbox has ended, and returns its command for a shell. That shell runs outside of all
   * sandboxes, or may at least write to this folder.
   */
  start(sandbox: SandboxOfGit): { readonly before: string; readonly command: string } {
    this.sandboxes.push(sandbox);
    // Bubblewrap notes it itself. "true", because a shell ends where ":" can't open a file.
    const before = sandbox.sandboxedWithBwrap ? '' : `true > ${quote(join(this.path, USED_NOTE))}\n`;
    return { before, command: sandbox.cmd.map(quote).join(' ') };
  }

  /**
   * To be told once Git runs: the folder stays until it has ended, also when GoodVibes is killed. `id` is what all that it starts is
   * known by. `isAllInside`: Git runs in the sandbox itself with all that, where nobody can note here that something was started.
   */
  begun(pid: number, id?: string, isAllInside = false): void {
    for (const { keepFor } of this.sandboxes) keepFor?.(pid);
    try {
      writeFileSync(join(this.path, GIT_NOTE), [processName(pid) ?? '', ...(id === undefined ? [] : [id])].join('\n'), { flag: 'wx' });
      if (isAllInside && !detectBubblewrapPath()) writeFileSync(join(this.path, USED_NOTE), '');
    } catch {
      // It is there already.
    }
    if (id !== undefined) keepMark({ [COMMAND_ID]: id });
  }

  /**
   * What is to be done once a sandbox has ended, if it goes on for what is left in it. It is done when the last one of this folder has
   * ended. False when none goes on.
   */
  isLater(sandbox: Pick<SandboxOfGit, 'release' | 'keepFor'>): boolean {
    const [pid] = this.left();
    if (pid === undefined) return false;
    sandbox.keepFor?.(pid);
    this.sandboxes.push({ cmd: [], sandboxedWithBwrap: true, ...sandbox });
    return true;
  }

  private left(): readonly number[] {
    return this.lives === undefined ? [] : sandboxesLeftIn(this.path).filter((pid) => processName(pid) !== null);
  }

  /** The run that has ended doesn't wait for that. What can't be deleted now is tried again before a later one. */
  remove(): void {
    const [pid] = this.left();
    if (pid === undefined) this.release();
    else {
      for (const { keepFor } of this.sandboxes) keepFor?.(pid);
      // What the programs have made so far is wanted now.
      carryOverNewFiles();
    }
    remove(this.path, () => this.release());
  }

  private release(): void {
    if (this.lives !== undefined) closeSync(this.lives);
    this.lives = undefined;
    for (const { release } of this.sandboxes.splice(0)) for (const note of release?.() ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
  }
}

const noteIn = (folder: string, name: string): string => {
  try {
    return readFileSync(join(folder, name), 'utf8');
  } catch {
    return '';
  }
};

/** Left behind by a service that was killed, once its run of Git has ended too, or by one that couldn't delete all of it. */
function isAbandoned(root: string, entry: string): boolean {
  const folder = join(root, entry);
  if (inUse.has(folder) || removals.has(folder)) return false;
  if (isProcessRunning(entry) && !entry.startsWith(`${serviceName()}-`)) return false;
  return !isProcessRunning(noteIn(folder, GIT_NOTE).split('\n')[0]!);
}

/** What the programs of a run have left running that sees its folder, or a sandbox of Bubblewrap that is there for such a one. */
async function leftIn(folder: string): Promise<readonly SeenProcess[]> {
  const sandboxes = sandboxesLeftIn(folder);
  if (sandboxes.length > 0) return lookAt(sandboxes);
  const id = noteIn(folder, GIT_NOTE).split('\n')[1];
  if (!id || !existsSync(join(folder, USED_NOTE))) return [];
  const { seen, holders } = await readWithHolders([id], false);
  return withChildren(seen, (one) => hasVariable(one, COMMAND_ID, id) || Boolean(holders.get(id)?.has(one.pid)));
}

const LONGEST_WAIT_MS = 10_000;

async function untilEnded(some: readonly SeenProcess[]): Promise<void> {
  let running = some;
  for (let wait = 50; running.length > 0; wait = Math.min(2 * wait, LONGEST_WAIT_MS)) {
    await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, wait)); });
    running = await stillRunning(running);
  }
}

/** `release` is for once nothing in the folder is needed any more. */
function remove(folder: string, release: () => void = () => {}): void {
  const removeAll = async (): Promise<void> => {
    const left = await leftIn(folder).catch(() => []);
    if (left.length > 0) {
      inUse.add(folder);
      // They can have started others meanwhile. Nobody waits for this.
      void untilEnded(left).then(() => remove(folder, release));
      return;
    }
    release();
    inUse.delete(folder);
    const id = noteIn(folder, GIT_NOTE).split('\n')[1];
    if (id) forgetMark({ [COMMAND_ID]: id });
    // What the programs have in the real `/tmp` is only known from the list in there.
    await removeSessionFolder(...temporaryPlace(folder));
    await removeWithContents(folder);
  };
  removals.set(folder, removeAll().catch(() => {}).finally(() => {
    removals.delete(folder);
  }));
}
