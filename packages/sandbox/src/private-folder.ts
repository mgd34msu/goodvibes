import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { detectBubblewrapPath } from './backends.ts';
import { listStandInRoots } from './paths.ts';
import { isProcessRunning, processName } from './process-start.ts';
import { removeSessionFolder, removeWithContents, sessionFolder } from './session-folder.ts';
import { untilSandboxIsKnown } from './spawn.ts';

/** What runs in a sandbox for one run of Git sees the same `/tmp`: what `sessionFolder` makes under the path of its private folder. */
const temporaryPlace = (folder: string): [name: string, dataDir: string] => [join(basename(dirname(folder)), basename(folder)), dirname(dirname(folder))];
/** In the private folder: which process Git is, and a folder in another place that goes with this one. */
const GIT_NOTE = 'git';
const ELSEWHERE_NOTE = 'elsewhere';

let ownName: string | undefined;
const serviceName = (): string => (ownName ??= processName(process.pid) ?? `${process.pid}-0`);

/** The folders of the runs of Git there are now, and the ones that are being deleted. */
const inUse = new Set<string>();
const removals = new Map<string, Promise<void>>();

/** A path in the folder where GoodVibes keeps its own data. */
export function inDataFolder(name: string): string {
  const place = listStandInRoots(process.env['HOME']?.trim() || homedir())[0];
  if (!place) throw new Error('the folder of GoodVibes was not found');
  return join(dirname(place), name);
}

/** A folder for one run of Git. It is covered in every sandbox: what lies in it may run outside, so nothing in there may write to it. */
export class PrivateFolder {
  readonly path: string;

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

  /** Makes a folder in another place that is deleted with this one. It is noted first, so that it doesn't stay when the service is killed. */
  makeElsewhere(folder: string): string {
    writeFileSync(join(this.path, ELSEWHERE_NOTE), folder, { flag: 'wx' });
    mkdirSync(folder, { mode: 0o700 });
    return folder;
  }

  /** To be told once Git runs: the folder stays until it has ended, also when GoodVibes is killed. */
  begun(pid: number): void {
    try {
      writeFileSync(join(this.path, GIT_NOTE), processName(pid) ?? '', { flag: 'wx' });
    } catch {
      // It is there already.
    }
  }

  /** The run that has ended doesn't wait for that. What can't be deleted now is tried again before a later one. */
  remove(): void {
    remove(this.path);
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
  return !isProcessRunning(noteIn(folder, GIT_NOTE));
}

function remove(folder: string): void {
  const removeAll = async (): Promise<void> => {
    const elsewhere = noteIn(folder, ELSEWHERE_NOTE);
    if (elsewhere) await removeWithContents(elsewhere);
    // What the programs have in the real `/tmp` is only known from the list in there.
    await removeSessionFolder(...temporaryPlace(folder));
    await removeWithContents(folder);
  };
  inUse.delete(folder);
  removals.set(folder, removeAll().catch(() => {}).finally(() => removals.delete(folder)));
}
