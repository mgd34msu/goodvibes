import { closeSync, constants, fstatSync, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { writeFileAtomic } from './fs-safety.ts';
import { openFolder } from './folder-handle.ts';
import { listStandInRoots, pathEntryLstat, resolveRealOrParent } from './paths.ts';
import { processName } from './process-start.ts';
import { denyInAnySpelling, escapeSbplString, type SeatbeltRules, withReadableTexts } from './seatbelt.ts';

/** In the names of the files with the rules for one command and with the folders made for it. The process that wrote them comes before. */
export const RULES = '-rules-';
export const MADE = '-made-';

let ownName: string | null | undefined;
let nextNumber = 0;

/** Which start of the computer this is. */
function currentStart(): string {
  const res = runBackendSyncProbe(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], { stdout: 'pipe', stderr: 'ignore' });
  return res.exitCode === 0 ? new TextDecoder().decode(res.stdout).trim() : '';
}

/** Tells a folder from another one of the same name. The number of its disk can change when the computer is started again. */
const idOf = (st: BigIntStats): string => `${st.ino}:${st.birthtimeNs}`;

/** Makes a folder and says which one it is, or nothing when it is there by now. What a program would make for its owner only is made that way. */
function makeFolder(path: string): string | undefined {
  const above = openFolder(resolveRealOrParent(dirname(path)));
  try {
    if (above.has(basename(path))) return undefined;
    above.folder(basename(path), 'make', /\/Library\//.test(path) ? 0o700 : 0o777).close();
    const fd = above.open(basename(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      return idOf(fstatSync(fd, { bigint: true }));
    } finally {
      closeSync(fd);
    }
  } finally {
    above.close();
  }
}

/** Where a file for one command goes, or nothing when no folder is there for it. */
function nextFile(homeDir: string, kind: string): string | undefined {
  const root = listStandInRoots(homeDir)[0];
  ownName ??= processName(process.pid);
  if (!root || !ownName) return undefined;
  nextNumber += 1;
  return join(root, `${ownName}${kind}${nextNumber}`);
}

function isWritten(file: string, text: string): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/** Puts the rules for one command into a file where no command can write. Nothing when that isn't possible. */
export function rulesInFile(homeDir: string, rules: string): string | undefined {
  const file = nextFile(homeDir, RULES);
  return file !== undefined && isWritten(file, rules) ? file : undefined;
}

/**
 * Makes these folders, and gives back the ones that it couldn't make. What is to be made is noted before, so that the empty ones
 * don't stay for ever, whenever GoodVibes or the computer stops. Without a note none is made.
 */
function makeFolders(homeDir: string, folders: readonly string[]): readonly string[] {
  const note = nextFile(homeDir, MADE);
  const start = currentStart();
  if (note === undefined || !start) return folders;
  const made: Record<string, string | null> = Object.fromEntries(folders.map((folder) => [folder, null]));
  const save = (): void => writeFileAtomic(note, JSON.stringify({ start, made }));
  try {
    save();
  } catch {
    return folders;
  }
  const failed: string[] = [];
  for (const folder of folders) {
    let id: string | undefined;
    try {
      id = makeFolder(folder);
    } catch {
      failed.push(folder);
    }
    if (id === undefined) delete made[folder];
    else made[folder] = id;
  }
  try {
    if (Object.keys(made).length > 0) save();
    else unlinkSync(note);
  } catch {
    // The first one still names them.
  }
  return failed;
}

/**
 * Gets everything ready for a command under these rules, and says how `sandbox-exec` is told about them. They are in a file:
 * macOS has one megabyte for the arguments and the environment of a program together, and the command may need all of that. The
 * file lies where no command can write.
 *
 * A folder above a closed place has to be there. A command can't make the closed place, but it could make the whole folder
 * somewhere else, with that place in it, and give it its name: for the rules that is the same as a new, empty one. So the ones
 * that are missing are made, and nothing can take their place. One that can't be made, such as on a full disk, is closed as a
 * whole.
 */
export function startSeatbelt(homeDir: string, { rules, missingAbove }: SeatbeltRules): { readonly args: readonly string[]; readonly end: () => void } {
  const missing = missingAbove.filter((folder) => !pathEntryLstat(folder)).sort((a, b) => a.length - b.length);
  const closed = missing.length > 0 ? makeFolders(homeDir, missing) : [];
  const all = withReadableTexts([rules, ...closed.map((folder) => `(deny file-write* (subpath "${escapeSbplString(folder)}"))`), ...denyInAnySpelling(closed)].join('\n'));
  const file = rulesInFile(homeDir, all);
  if (file === undefined) return { args: ['-p', all], end: () => {} };
  return {
    args: ['-f', file],
    end: () => {
      try {
        unlinkSync(file);
      } catch {
        // It is removed with the next start of GoodVibes.
      }
    },
  };
}

/**
 * Takes away the folders that such a note names, if they are still the same and empty. Only after the computer was started
 * again: until then something that a command has left running may still wait for them to be gone. Whether that is done.
 */
export function removeMadeFolders(note: string): boolean {
  let start = '';
  let made: readonly (readonly [folder: string, id: unknown])[] = [];
  let noted = 0n;
  try {
    const written: unknown = JSON.parse(readFileSync(note, 'utf8'));
    noted = lstatSync(note, { bigint: true }).mtimeNs;
    if (typeof written !== 'object' || written === null || !('start' in written) || !('made' in written)) return true;
    if (typeof written.start === 'string') start = written.start;
    if (typeof written.made === 'object' && written.made !== null) made = Object.entries(written.made);
  } catch {
    return true;
  }
  const now = currentStart();
  if (!start || !now || start === now) return false;
  for (const [folder, id] of [...made].sort(([a], [b]) => b.length - a.length)) {
    try {
      const st = lstatSync(folder, { bigint: true });
      // Without an ID, GoodVibes stopped before it could note which one it has made. An older folder is none of them.
      if (id === null ? st.birthtimeNs >= noted : idOf(st) === id) rmdirSync(folder);
    } catch {
      // It is gone, or something is in it by now.
    }
  }
  return true;
}
