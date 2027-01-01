/**
 * `agy acp` unpacks itself into the temporary folder at every start, tens of megabytes each time, and
 * removes that only when it ends in good order. So each run gets a temporary folder of its own, and
 * GoodVibes removes what is left of the unpacked copy: after the run, or before a later start when
 * GoodVibes itself was gone by then.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { isMakerRunning, openFolder, type HeldFolder } from '@goodvibes/sandbox';
import { isMissing, isNoFolder } from './managed-folders.ts';

const FOLDER_PREFIX = 'agy-';

interface RunRecord {
  readonly pid: number;
  /** Its real path. */
  readonly folder: string;
  /**
   * What lay in the folder when the program first answered: its unpacked copy. Absent before that, when
   * nothing else can be in there. What comes later belongs to the conversation, and stays.
   */
  readonly unpacked?: readonly string[] | undefined;
}

/** Among GoodVibes' own data, where no program in a sandbox can write down another folder to delete. */
export function antigravityRunsFolder(dataDir: string): string {
  return join(dataDir, 'runtime', 'antigravity');
}

/**
 * Opens the folder of a run, and the one around it. Nothing when it is gone. The program can have put a link in its place,
 * which is not followed.
 */
function openRunFolder(path: string): { readonly folder: HeldFolder; readonly around: HeldFolder } | undefined {
  let around: HeldFolder | undefined;
  try {
    around = openFolder(dirname(path));
    const folder = around.folder(basename(path));
    return { folder, around };
  } catch (err) {
    around?.close();
    if (isMissing(err) || isNoFolder(err)) return undefined;
    throw err;
  }
}

async function removeUnpacked({ folder: path, unpacked }: Pick<RunRecord, 'folder' | 'unpacked'>): Promise<void> {
  const opened = openRunFolder(path);
  if (!opened) return;
  const { folder, around } = opened;
  try {
    for (const name of folder.names()) {
      if (!unpacked || unpacked.includes(name)) await folder.removeAll(name);
    }
    try {
      around.removeEmpty(basename(path));
    } catch {
      // The conversation has left something in it.
    }
  } finally {
    folder.close();
    around.close();
  }
}

export class AntigravityRunFolder {
  /** Short, because sockets are made in it, and their paths may not be long. */
  readonly path: string;
  private readonly realPath: string;
  private readonly record: string;
  private pid: number | undefined;
  private unpacked: readonly string[] | undefined;
  private removed: Promise<void> | undefined;

  /** `records`: see `antigravityRunsFolder`. */
  constructor(records: string, tmp: string) {
    mkdirSync(records, { recursive: true, mode: 0o700 });
    this.record = join(records, `${randomUUID()}.json`);
    this.path = mkdtempSync(join(tmp, FOLDER_PREFIX));
    this.realPath = realpathSync(this.path);
  }

  private write(): void {
    if (this.removed || this.pid === undefined) return;
    try {
      const record: RunRecord = { pid: this.pid, folder: this.realPath, unpacked: this.unpacked };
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
      const opened = openRunFolder(this.realPath);
      if (!opened) return;
      try {
        this.unpacked = opened.folder.names();
      } finally {
        opened.folder.close();
        opened.around.close();
      }
    } catch {
      return;
    }
    this.write();
  }

  /** Resolves when the copy is gone. What can't be deleted now is tried again before a later start. */
  end(): Promise<void> {
    return this.removed ??= this.remove();
  }

  private async remove(): Promise<void> {
    try {
      await removeUnpacked({ folder: this.realPath, unpacked: this.unpacked });
      rmSync(this.record, { force: true });
    } catch (err) {
      console.warn(`[goodvibes] Could not delete what Antigravity has unpacked: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function readRecord(file: string): Partial<RunRecord> {
  const text = readFileSync(file, 'utf8');
  try {
    return JSON.parse(text) as Partial<RunRecord>;
  } catch {
    // The computer went off while it was written.
    return {};
  }
}

/** Removes the unpacked copies of runs that ended while GoodVibes did not see it. */
export async function removeLeftRuns(records: string): Promise<void> {
  let names: readonly string[];
  try {
    names = readdirSync(records);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(records, name);
    try {
      const { pid, folder, unpacked } = readRecord(file);
      // The record was written once the program ran.
      if (typeof pid === 'number' && isMakerRunning(pid, file)) continue;
      if (typeof folder === 'string' && basename(folder).startsWith(FOLDER_PREFIX)) await removeUnpacked({ folder, unpacked });
      rmSync(file, { force: true });
    } catch (err) {
      // Another start may have been at it at the same time.
      if (!isMissing(err)) console.warn(`[goodvibes] Could not clear up after an earlier Antigravity: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
