import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noteNeeded, ownPlace } from './sandbox-support-folders.ts';

/**
 * The person's own settings for Git are closed to commands, which are told others (`gitIdentityFolder`). This is a copy of
 * those for one command, so that `git config --global` works in it. What it sets there goes with the command.
 */
export interface GlobalSettings {
  /** With the settings file named `0` in it. */
  readonly folder: string;
  /** Where kept scripts and covers for this copy can be. */
  readonly beside: string;
  /** For when the command has ended. Gives what to say when it has set something. */
  release(): readonly string[];
}

/** What a command writes to the second place for them, `.config/git/config`, where links can stand for both. */
export const SECOND_SETTINGS = 'second';

interface Copy {
  readonly folder: string;
  /** What tells whether something in it was changed. */
  readonly state: string;
}

/** Those that no command has at the moment, by their session and what they are a copy of. */
const free = new Map<string, Copy[]>();

const stateOf = (folder: string): string => ['', ...readdirSync(folder).sort()].map((name) => {
  const { ino, size, ctimeNs } = statSync(join(folder, name), { bigint: true });
  return `${name} ${ino} ${size} ${ctimeNs}`;
}).join('\0');

function isUnchanged({ folder, state }: Copy): boolean {
  try {
    return stateOf(folder) === state;
  } catch {
    return false;
  }
}

/**
 * Whether a file in it says something else than its source. Git also writes one anew when it sets what was set already, and a command
 * can close the folder or give it other permissions. What a command has put in a file's place is not waited for.
 */
function saysOther(folder: string, source: string | null): boolean {
  try {
    return readdirSync(folder).includes(SECOND_SETTINGS) || (source === null ? ['0'] : readdirSync(source)).some((name) => {
      const before = source === null ? Buffer.alloc(0) : readFileSync(join(source, name));
      const file = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        // Git leaves the quotation marks out where it can, so what says the same is never longer. The case of a name means nothing.
        const says = (text: Buffer): string => text.toString('latin1').replaceAll('"', '').replace(/^\t[\w-]+/gm, (name) => name.toLowerCase());
        return fstatSync(file).size > before.length || says(readFileSync(file)) !== says(before);
      } finally {
        closeSync(file);
      }
    });
  } catch {
    return false;
  }
}

/** What a command has left running may still be at work in there: so nothing is followed or written over. */
function fill(folder: string, source: string | null): Copy {
  for (const name of readdirSync(folder)) unlinkSync(join(folder, name));
  for (const name of source === null ? ['0'] : readdirSync(source)) {
    writeFileSync(join(folder, name), source === null ? '' : readFileSync(join(source, name)), { flag: 'wx', mode: 0o600 });
  }
  return { folder, state: stateOf(folder) };
}

/** The same folder again if that is possible. A command can have closed it, or made a folder in it, and it goes when it isn't needed for long. */
function fillAgain(copy: Copy, source: string | null): Copy | undefined {
  try {
    return isUnchanged(copy) ? copy : fill(copy.folder, source);
  } catch {
    return undefined;
  }
}

/** `source` is the folder of `gitIdentityFolder`, or null if that has nothing to tell. Null when a copy can't be written. */
export function globalSettings(source: string | null, sessionFolder: string): GlobalSettings | null {
  const beside = ownPlace(join(sessionFolder, 'git'));
  const key = `${beside}\0${source ?? ''}`;
  const ready = free.get(key) ?? [];
  free.set(key, ready);
  const last = ready.pop();
  let copy = last && fillAgain(last, source);
  if (!copy) {
    try {
      mkdirSync(beside, { recursive: true, mode: 0o700 });
      copy = fill(mkdtempSync(join(beside, 'global-')), source);
    } catch {
      return null;
    }
  }
  const own = copy;
  noteNeeded(own.folder);
  return {
    folder: own.folder,
    beside,
    release: () => {
      const wasTouched = !isUnchanged(own);
      const isSet = wasTouched && saysOther(own.folder, source);
      const again = wasTouched ? fillAgain(own, source) : own;
      if (again) ready.push(again);
      return isSet
        ? ['What `git config --global` set here counted for this command only, because your own Git settings are closed to commands. '
          + '`git config` without `--global` sets it for the repository.']
        : [];
    },
  };
}
