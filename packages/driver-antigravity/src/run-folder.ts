/**
 * `agy acp` unpacks itself into the temporary folder at every start, tens of megabytes each time, and
 * removes that only when it ends in good order. So each run gets a temporary folder of its own, and
 * GoodVibes removes what is left of the unpacked copy: after the run, or before a later start when
 * GoodVibes itself was gone by then.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { removeTreeSync } from '@goodvibes/sandbox';
import type { AntigravityProfilePaths } from './profile.ts';

const FOLDER_PREFIX = 'agy-';

interface RunRecord {
  readonly pid: number;
  readonly folder: string;
  /**
   * What lay in the folder when the program first answered: its unpacked copy. Absent before that, when
   * nothing else can be in there. What comes later belongs to the conversation, and stays.
   */
  readonly unpacked?: readonly string[] | undefined;
}

function runsFolder(paths: Pick<AntigravityProfilePaths, 'profileDir'>): string {
  return join(paths.profileDir, 'runs');
}

function removeUnpacked({ folder, unpacked }: Pick<RunRecord, 'folder' | 'unpacked'>): void {
  try {
    for (const name of readdirSync(folder)) {
      if (!unpacked || unpacked.includes(name)) removeTreeSync(join(folder, name));
    }
    rmdirSync(folder);
  } catch {
    // It is gone already, or the conversation has left something in it.
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

export class AntigravityRunFolder {
  /** Short, because sockets are made in it, and their paths may not be long. */
  readonly path: string;
  private readonly record: string;
  private pid: number | undefined;
  private unpacked: readonly string[] | undefined;
  private isOver = false;

  constructor(paths: Pick<AntigravityProfilePaths, 'profileDir'>, tmp: string) {
    this.path = mkdtempSync(join(tmp, FOLDER_PREFIX));
    mkdirSync(runsFolder(paths), { recursive: true, mode: 0o700 });
    this.record = join(runsFolder(paths), `${randomUUID()}.json`);
  }

  private write(): void {
    if (this.isOver || this.pid === undefined) return;
    try {
      const record: RunRecord = { pid: this.pid, folder: this.path, unpacked: this.unpacked };
      writeFileSync(this.record, JSON.stringify(record), { mode: 0o600 });
    } catch (err) {
      console.warn(`[goodvibes] Could not record the temporary folder of Antigravity: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  programStarted(program: AcpSubprocessLike): void {
    this.pid = program.pid;
    this.write();
    void program.exited.catch(() => {}).then(() => this.end());
  }

  /** The program has given its first answer, so its copy is complete. */
  programAnswered(): void {
    try {
      this.unpacked = readdirSync(this.path);
    } catch {
      return;
    }
    this.write();
  }

  end(): void {
    if (this.isOver) return;
    this.isOver = true;
    removeUnpacked({ folder: this.path, unpacked: this.unpacked });
    rmSync(this.record, { force: true });
  }
}

/** Removes the unpacked copies of runs that ended while GoodVibes did not see it. */
export function removeLeftRuns(paths: Pick<AntigravityProfilePaths, 'profileDir'>): void {
  let names: readonly string[];
  try {
    names = readdirSync(runsFolder(paths));
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(runsFolder(paths), name);
    try {
      const { pid, folder, unpacked } = JSON.parse(readFileSync(file, 'utf8')) as Partial<RunRecord>;
      if (typeof pid === 'number' && isRunning(pid)) continue;
      if (typeof folder === 'string' && basename(folder).startsWith(FOLDER_PREFIX)) {
        removeUnpacked({ folder, unpacked });
      }
      rmSync(file, { force: true });
    } catch (err) {
      console.warn(`[goodvibes] Could not clear up after an earlier Antigravity: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
