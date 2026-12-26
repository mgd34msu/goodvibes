import { closeSync, constants, fstatSync, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { openFolder } from './held-folder.ts';
import { listStandInRoots, pathEntryLstat, resolveRealOrParent } from './paths.ts';
import { processName } from './process-start.ts';
import { denyInAnySpelling, escapeSbplString, type SeatbeltRules } from './seatbelt.ts';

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

/** Makes a folder where nothing is, and says which one it is. What a program would make for its owner only is made that way. */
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

/**
 * Gets everything ready for a command under these rules, and says how `sandbox-exec` is told about them. They are in a file:
 * macOS has one megabyte for the arguments and the environment of a program together, and the command may need all of that. The
 * file lies where no command can write.
 *
 * A folder above a closed place has to be there. A command can't make the closed place, but it could make the whole folder
 * somewhere else, with that place in it, and give it its name: for the rules that is the same as a new, empty one. So the ones
 * that are missing are made, and nothing can take their place.
 */
export function startSeatbelt(homeDir: string, { rules, missingAbove }: SeatbeltRules): { readonly args: readonly string[]; readonly end: () => void } {
  const root = listStandInRoots(homeDir)[0];
  ownName ??= processName(process.pid);
  const write = (kind: string, text: string): string | undefined => {
    if (!root || !ownName) return undefined;
    nextNumber += 1;
    const file = join(root, `${ownName}${kind}${nextNumber}`);
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
      return file;
    } catch {
      return undefined;
    }
  };

  let all = rules;
  const made: Record<string, string> = {};
  for (const folder of [...missingAbove].sort((a, b) => a.length - b.length)) {
    if (pathEntryLstat(folder)) continue;
    try {
      const id = makeFolder(folder);
      if (id !== undefined) made[folder] = id;
    } catch {
      // It is closed as a whole when it can't be made, such as on a full disk.
      all += `\n(deny file-write* (subpath "${escapeSbplString(folder)}"))\n${denyInAnySpelling([folder]).join('\n')}`;
    }
  }
  if (Object.keys(made).length > 0) write(MADE, JSON.stringify({ start: currentStart(), made }));

  const file = write(RULES, all);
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
  try {
    const written: unknown = JSON.parse(readFileSync(note, 'utf8'));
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
      if (idOf(lstatSync(folder, { bigint: true })) === id) rmdirSync(folder);
    } catch {
      // It is gone, or something is in it by now.
    }
  }
  return true;
}
