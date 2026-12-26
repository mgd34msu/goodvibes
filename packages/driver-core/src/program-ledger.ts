/**
 * A small file for each running program, so that the next daemon can end what this one had to leave
 * behind. Mostly the program's own watcher has done that by then (see `program-remains.ts`).
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unfinishedName } from '@goodvibes/sandbox';
import { canReadProcesses, lookAt, type SeenProcess } from './processes.ts';
import { endRemains, type ProgramIdentity } from './program-remains.ts';

/** The daemon's start waits for this, so it is shorter than for a program that is stopped. */
const LEFTOVER_GRACE_MS = 2_000;

interface NamedProcess {
  readonly pid: number;
  readonly startTime: string;
}

interface ProgramRecord extends ProgramIdentity, NamedProcess {
  /** The daemon that started it. */
  readonly owner: NamedProcess;
}

const recordsFolder = (stateDir: string): string => join(stateDir, 'runtime', 'programs');

function warn(what: string, err: unknown): void {
  console.warn(`[goodvibes] ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

function nameOf({ pid, startTime }: SeenProcess): NamedProcess {
  return { pid, startTime };
}

async function writeRecord(folder: string, record: ProgramRecord): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `${record.pid}.json`);
  // Renamed when it is whole. A name that is not only digits is never read.
  const unfinished = join(folder, unfinishedName(`${record.pid}.json`));
  await writeFile(unfinished, JSON.stringify(record), { mode: 0o600 });
  await rename(unfinished, file);
}

/** Keeps a record of the program until `over`: when neither it nor anything it started is left. */
export function recordProgram(
  stateDir: string,
  program: ProgramIdentity & { readonly pid: number },
  over: Promise<unknown>,
): void {
  if (program.pid <= 1 || !canReadProcesses) return;
  const folder = recordsFolder(stateDir);
  const written = (async (): Promise<void> => {
    const seen = await lookAt([program.pid, process.pid]);
    const itself = seen.find(({ pid }) => pid === program.pid);
    const owner = seen.find(({ pid }) => pid === process.pid);
    // Ended already, and its number may be another's.
    if (!owner || itself?.parentPid !== owner.pid) return;
    await writeRecord(folder, { ...nameOf(itself), id: program.id, unit: program.unit, owner: nameOf(owner) });
  })().catch((err: unknown) => warn('Could not record a running program', err));
  const remove = async (): Promise<void> => {
    await written;
    // One that stays is removed by the next daemon.
    await rm(join(folder, `${program.pid}.json`), { force: true }).catch(() => {});
  };
  void over.then(remove, remove);
}

function readNamedProcess(raw: unknown): NamedProcess | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const { pid, startTime } = raw as { readonly pid?: unknown; readonly startTime?: unknown };
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && typeof startTime === 'string' && startTime
    ? { pid, startTime }
    : undefined;
}

function readRecord(text: string): ProgramRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const itself = readNamedProcess(raw);
  if (!itself) return undefined;
  const { id, unit, owner } = raw as { readonly id?: unknown; readonly unit?: unknown; readonly owner?: unknown };
  const startedBy = readNamedProcess(owner);
  const isSound = startedBy !== undefined
    && typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)
    && (unit === undefined || (typeof unit === 'string' && /^goodvibes-[a-z-]+-[0-9a-f]{8}\.scope$/.test(unit)));
  return isSound ? { ...itself, id, unit, owner: startedBy } : undefined;
}

/** The process, if it is still the one that was recorded. */
async function findAgain({ pid, startTime }: NamedProcess): Promise<SeenProcess | undefined> {
  const [seen] = await lookAt([pid]);
  return seen?.startTime === startTime ? seen : undefined;
}

async function stopLeftover(file: string): Promise<void> {
  const record = readRecord(await readFile(file, 'utf8').catch(() => ''));
  if (record) {
    // Two daemons can share a folder.
    if (await findAgain(record.owner)) return;
    await endRemains(record, { leftover: await findAgain(record), graceMs: LEFTOVER_GRACE_MS });
  }
  await rm(file, { force: true });
}

/** Ends what the programs of an earlier daemon have left. Call once, before any program is started. */
export async function stopLeftoverPrograms(stateDir: string): Promise<void> {
  if (!canReadProcesses) return;
  const folder = recordsFolder(stateDir);
  const names = await readdir(folder).catch(() => []);
  await Promise.all(names.filter((name) => /^\d+\.json$/.test(name)).map((name) =>
    stopLeftover(join(folder, name)).catch((err: unknown) => warn('Could not stop a program an earlier start left running', err))));
}
