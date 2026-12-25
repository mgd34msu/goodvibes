import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { listStandInRoots } from './paths.ts';
import { removeOldSessionFolders, sessionFolder } from './session-folder.ts';

/** What runs in a sandbox for one run of Git sees the same `/tmp`. In the private folder of that run it has this name. */
const FOR_ONE_RUN = 'commit';

/** A folder for one run of Git. It is covered in every sandbox: what lies in it may run outside, so nothing in there may write to it. */
export class PrivateFolder {
  readonly path: string;

  constructor(kind: 'commit-hooks' | 'git-filters') {
    const place = listStandInRoots(process.env['HOME']?.trim() || homedir())[0];
    if (!place) throw new Error('the folder of GoodVibes was not found');
    const root = join(dirname(place), kind);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    clearAbandoned(root);
    this.path = mkdtempSync(join(root, `${process.pid}-`));
  }

  /** What stands in for the folder of a session, see `wrapContainedCommand`: with it, a program sees all that an agent's commands see. */
  makeSessionFolder(): string {
    const folder = sessionFolder(FOR_ONE_RUN, this.path);
    if (!folder) throw new Error('no folder could be made for their temporary files');
    return folder;
  }

  /** To be told once Git runs: the folder stays until it has ended, also when GoodVibes is killed. */
  begun(pid: number): void {
    try {
      writeFileSync(join(this.path, 'git'), String(pid), { flag: 'wx' });
    } catch {
      // It is there already.
    }
  }

  /** Nobody waits for that. What is still left goes before a later run. */
  remove(): void {
    remove(this.path);
  }
}

const remove = (folder: string): void => {
  void removeOldSessionFolders(() => new Set(), folder).then(() => rm(folder, { recursive: true, force: true })).catch(() => {});
};

const isRunning =(pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Removes what a service that was killed has left behind, once its run of Git has ended too. */
function clearAbandoned(root: string): void {
  for (const entry of readdirSync(root)) {
    if (isRunning(Number.parseInt(entry, 10) || process.pid)) continue;
    let git = 0;
    try {
      git = Number(readFileSync(join(root, entry, 'git'), 'utf8'));
    } catch {
      // It never came to it.
    }
    if (!git || !isRunning(git)) remove(join(root, entry));
  }
}
