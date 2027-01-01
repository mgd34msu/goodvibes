/**
 * Folders with what GoodVibes gives its commands and its own Git: settings with the name and email of the person, a `git` that comes
 * before the real one, libraries. Each is called after what is in it, stays for the next command, and is made again whenever it is
 * missing. But what has to be in them changes with the settings of the person, with the projects and with their worktrees. So each
 * process of GoodVibes has its own, deletes those that it hasn't needed for long, and the next one deletes what is left of it.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { runningFrom, runningIn, sandboxNameOf } from './mac-process-tree.ts';
import { mayLookFor } from './mac-processes.ts';
import { remembered } from './paths.ts';
import { isProcessRunning, serviceName } from './process-start.ts';
import { removeWithContents } from './session-folder.ts';

/** Only when there are more, something is deleted. It takes less than a millisecond to make one again. */
const MOST_UNUSED = 100;

/** How many need each of them now. The one that somebody has needed last comes last. */
const needs = new Map<string, number>();
/** What the command that is being prepared needs of them. */
let ofCommand: Set<string> | undefined;

/** Where the ones of earlier processes have been looked for already. */
const cleared = new Set<string>();

/** The place for those of this process, beside the ones of others. */
export function ownPlace(all: string): string {
  if (!cleared.has(all)) {
    cleared.add(all);
    // What stays is there for the next process.
    void deleteLeft(all).catch(() => {});
  }
  return join(all, serviceName());
}

type KeptFiles = ReadonlyArray<readonly [path: string, content: string | Uint8Array | (() => Uint8Array), mode?: number]>;

/** A folder with these files that stays for later. `all` comes from `ownPlace`, and the name is another one for every other content. */
export function folderWith(all: string, name: string, files: KeptFiles): string | null {
  const folder = join(all, name);
  const isThere = (): boolean => files.every(([path]) => existsSync(join(folder, path)));
  let fresh = '';
  try {
    if (!isThere()) {
      mkdirSync(all, { recursive: true, mode: 0o700 });
      fresh = mkdtempSync(join(all, 'new-'));
      for (const [path, content, mode = 0o600] of files) {
        mkdirSync(dirname(join(fresh, path)), { recursive: true, mode: 0o700 });
        writeFileSync(join(fresh, path), typeof content === 'function' ? content() : content, { mode });
      }
      renameSync(fresh, folder);
    }
  } catch {
    if (fresh) rmSync(fresh, { recursive: true, force: true });
    if (!isThere()) return null;
  }
  noteNeeded(folder);
  return folder;
}

/** To be told whenever somebody gets such a folder, new or not. */
export function noteNeeded(folder: string): void {
  const count = needs.get(folder);
  needs.delete(folder);
  needs.set(folder, count ?? 0);
  ofCommand?.add(folder);
  if (count === undefined) void deleteUnused();
}

/** Those among these folders stay until what this returns is called. */
export function keepFolders(folders: Iterable<string>): () => void {
  let kept = [...folders].filter((folder) => needs.has(folder));
  const count = (more: number): void => {
    for (const folder of kept) {
      const before = needs.get(folder) ?? 0;
      needs.delete(folder);
      needs.set(folder, before + more);
    }
  };
  count(1);
  return () => {
    count(-1);
    kept = [];
  };
}

/** For a command that is prepared: what it needs of them, and those among `given`, stay until `end` is called. */
export function withKeptFolders<T extends { readonly id?: string | undefined }>(prepare: () => T, given: readonly string[]): { readonly prepared: T; readonly end: () => void } {
  const before = ofCommand;
  const needed = ofCommand = new Set(given);
  try {
    const prepared = prepare();
    const end = keepFolders(needed);
    const { id } = prepared;
    return { prepared, end: id === undefined ? end : () => endOnMac({ id, end }) };
  } finally {
    ofCommand = before;
  }
}

/** Commands that have ended on macOS, by the id of their sandbox. Something that one has left running there may still go on with its folders. */
const ended = new Set<{ readonly id: string; readonly end: () => void }>();

/** Looking for that after each command would take too long. */
function endOnMac(command: { readonly id: string; readonly end: () => void }): void {
  ended.add(command);
  if (ended.size > MOST_UNUSED) lookAfterEnded();
}

function lookAfterEnded(): void {
  if (ended.size === 0) return;
  try {
    const left = runningIn(serviceName());
    for (const command of ended) {
      if (left.some((pid) => mayLookFor(pid, sandboxNameOf(command.id)))) continue;
      ended.delete(command);
      command.end();
    }
  } catch {
    // The system doesn't say it.
  }
}

/** The older half of those that nobody needs, once there are too many. */
function oldOnes(): readonly string[] {
  if (needs.size <= MOST_UNUSED) return [];
  const unused = [...needs].flatMap(([folder, count]) => (count === 0 ? [folder] : []));
  return unused.length <= MOST_UNUSED ? [] : unused.slice(0, unused.length / 2);
}

let isDeleting = false;

async function deleteUnused(): Promise<void> {
  if (isDeleting || needs.size <= MOST_UNUSED) return;
  lookAfterEnded();
  const old = oldOnes();
  if (old.length === 0) return;
  isDeleting = true;
  const used = await stillUsed(old);
  isDeleting = false;
  const now = new Set(oldOnes());
  // All at once: who needs one of them from now on makes it again.
  const aside = old.flatMap((folder) => (now.has(folder) && !used.has(folder) ? moveAside(folder) : []));
  for (const folder of aside) await removeWithContents(folder).catch(() => {});
}

/** Where it is then. Nowhere if it has gone with its session. */
function moveAside(folder: string): string[] {
  needs.delete(folder);
  const aside = join(dirname(folder), `old-${randomUUID()}`);
  try {
    renameSync(folder, aside);
    return [aside];
  } catch {
    return [];
  }
}

/** Process names as `serviceName` gives them. */
const OF_PROCESS = /^\d+-\w+$/;

async function deleteLeft(all: string): Promise<void> {
  const isRunning = remembered(isProcessRunning);
  const left = namesIn(all).flatMap((name) => (name === serviceName() || (OF_PROCESS.test(name) && isRunning(name)) ? [] : [join(all, name)]));
  if (left.length === 0) return;
  const used = await stillUsed(left);
  for (const folder of left) if (!used.has(folder)) await removeWithContents(folder).catch(() => {});
}

function namesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Those of these folders that something goes on with which a command has left running. Where no sandbox ends it, it may even go on after
 * its GoodVibes, and so may a Git of GoodVibes itself. A program finds them by its variables, which it has from there. macOS doesn't show
 * those of its own programs, but tells which GoodVibes a sandbox is from. Those of this one stay by themselves, see `endOnMac`.
 */
async function stillUsed(folders: readonly string[]): Promise<ReadonlySet<string>> {
  if (process.platform === 'darwin') {
    try {
      return new Set(folders.filter((folder) => OF_PROCESS.test(basename(folder)) && runningFrom(basename(folder)).length > 0));
    } catch {
      // The system doesn't say it.
      return new Set(folders);
    }
  }
  const used = new Set<string>();
  const bytesOf = (path: string): string => Buffer.from(path).toString('latin1');
  const names = folders.map((folder) => [folder, bytesOf(folder)] as const);
  const places = [...new Set(folders.map((folder) => bytesOf(dirname(folder))))];
  for (const pid of await readdir('/proc').catch(() => [])) {
    const variables = /^\d+$/.test(pid) ? await readFile(`/proc/${pid}/environ`, 'latin1').catch(() => '') : '';
    if (places.some((place) => variables.includes(place))) for (const [folder, name] of names) if (variables.includes(name)) used.add(folder);
  }
  return used;
}
