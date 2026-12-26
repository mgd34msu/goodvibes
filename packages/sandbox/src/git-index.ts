import { askGitWith } from './git-settings.ts';

/** What Git keeps about each file for itself: which times and which size it had when it was last looked at. */
const SEEN_LAST = /\0 {2}ctime: .*\n {2}mtime: .*\n {2}dev: .*\n {2}uid: .*\n {2}size: \d+\tflags: ([0-9a-f]+)\n/g;
/** Which side of a conflict it is, whether it is taken for unchanged, is only to be added, or is not checked out. */
const FLAGS = 0x3000 | 0x8000 | 0x20000000 | 0x40000000;

/** Every entry of an index file, with its path, mode, object and flags. Null if it can't be read. */
function entriesOf(own: string, file: string): string | null {
  const listed = askGitWith(
    [`GIT_INDEX_FILE=${file}`],
    '--git-dir', own, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '-z', '--stage', '-v', '--debug',
  );
  return listed && Buffer.from(listed).toString('latin1').replace(SEEN_LAST, (_, flags: string) => `\0${Number.parseInt(flags, 16) & FLAGS}\n`);
}

/**
 * Whether two index files of the repository in the folder `own` say the same about every file. `git status` writes a new one
 * whenever the times of a file have changed.
 */
export function haveSameEntries(own: string, a: string, b: string): boolean {
  const entries = entriesOf(own, a);
  return entries !== null && entries === entriesOf(own, b);
}
