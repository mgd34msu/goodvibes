/**
 * `ssh` takes a file that its settings include only when root or the one who starts it owns it. In the user namespace of Bubblewrap
 * there is no root: its files belong to nobody there, and so `ssh` ended at each of those in `/etc/ssh/ssh_config.d`. In their places, a
 * command sees copies that belong to the person.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hashOf, keptFolder } from './git-identity.ts';
import type { Mount } from './mounts.ts';
import { isPathAtOrInside } from './paths.ts';

const SETTINGS = '/etc/ssh/ssh_config';

interface Included {
  /** Which files of root these are, and what is in them. */
  readonly files: readonly (readonly [path: string, text: Buffer])[];
  readonly name: string;
  /** All that was looked at, and in which state it was. Undefined where that doesn't tell of every change. */
  readonly states: ReadonlyMap<string, string> | undefined;
}

/** Another one after every change of a file, or of what is in a folder. */
function stateOf(path: string): string {
  const st = statSync(path, { bigint: true, throwIfNoEntry: false });
  return st === undefined ? '' : `${st.dev} ${st.ino} ${st.size} ${st.ctimeNs}`;
}

/** What the settings of the computer include, whatever the condition. */
function readIncluded(): Included {
  const [found, seen, states] = [new Map<string, Buffer>(), new Set<string>(), new Map<string, string>()];
  let hasAllStates = true;
  /** The files that a pattern in the settings stands for. */
  const filesFor = (pattern: string): readonly string[] => {
    const path = resolve(dirname(SETTINGS), pattern);
    const wildcard = path.search(/[*?[]/);
    if (wildcard < 0) return [path];
    const folder = path.slice(0, path.lastIndexOf('/', wildcard) + 1);
    if (path.includes('/', wildcard)) hasAllStates = false;
    const state = stateOf(folder);
    states.set(folder, state);
    return state === '' ? [] : [...new Bun.Glob(path.slice(folder.length)).scanSync({ cwd: folder, onlyFiles: false })].map((name) => join(folder, name)).sort();
  };
  const look = (file: string, isIncluded: boolean): void => {
    try {
      states.set(file, stateOf(file));
      const path = realpathSync(file);
      if (seen.has(path)) return;
      seen.add(path);
      const { uid, mode } = statSync(path);
      const text = readFileSync(path);
      // `ssh` refuses a file that others can write to wherever it runs.
      if (isIncluded && uid === 0 && (mode & 0o022) === 0) found.set(path, text);
      for (const [, all = ''] of text.toString('latin1').matchAll(/^[ \t]*include(?:[ \t]*=[ \t]*|[ \t]+)(.*)$/gim)) {
        for (const [, inQuotes, plain = ''] of all.matchAll(/"([^"]*)"|([^\s"#][^\s"]*)|#.*/g)) {
          const pattern = inQuotes ?? plain;
          if (pattern !== '') for (const one of filesFor(Buffer.from(pattern, 'latin1').toString())) look(one, true);
        }
      }
    } catch {
      // It isn't there, or the person can't read it, and neither can their `ssh`.
    }
  };
  look(SETTINGS, false);
  const files = [...found];
  return { files, name: `ssh-${hashOf(Buffer.concat(files.flatMap(([path, text]) => [Buffer.from(`${path}\0${text.length}\0`), text])))}`, states: hasAllStates ? states : undefined };
}

let known: Included | undefined;

/** Looked at again for every command, and read again when something has changed. */
function includedFiles(): Included {
  if (known?.states && [...known.states].every(([path, state]) => stateOf(path) === state)) return known;
  known = readIncluded();
  return known;
}

/** For Bubblewrap. */
export function sshSettingsMounts(home: string): readonly Mount[] {
  // Everything belongs to root there as well when it is started by root.
  if (home === '' || process.getuid?.() === 0) return [];
  const { files, name } = includedFiles();
  const folder = files.length === 0 ? null : keptFolder(home, name, files.map(([, text], i) => [String(i), text]));
  // One in the home folder is the command's own business.
  return folder === null ? [] : files.flatMap(([path], i) => (isPathAtOrInside(path, home) ? [] : [{ kind: 'ro-bind', source: join(folder, String(i)), path } as const]));
}
