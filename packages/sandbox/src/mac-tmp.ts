/**
 * What commands have in `/tmp` on macOS. Nothing can stand in its place for them, so they get the one of the computer, as with
 * Landlock: what others have in it is closed to them, and they can make what they like beside it. That is settled by the rules a
 * command starts with, and the system doesn't tell who has made something. So GoodVibes looks at what is there when a command
 * begins and when it ends: what has come up while commands ran belongs to the session of the one that names it, or else to the
 * sessions of all that ran.
 */
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runningIn } from './mac-process-tree.ts';
import { listensOnMac } from './mac-processes.ts';
import { isPathAtOrInside } from './paths.ts';
import { refusedIn } from './refused-names.ts';
import { noteOnNames, OTHERS_IN_TMP, tmuxFolder } from './session-folder.ts';

const TMP = '/tmp';
/** In the folder of a session: what its commands have made in `/tmp`, for after a restart. */
const LIST = 'tmp-made';
/** The first part of a path in there, as a command has it in its text. */
const NAMED = /(?<![\w.-])(?:\/private)?\/tmp\/+([^\s/'"`$;&|<>()\\*?[\]{}:,=]+)/g;

const withoutPrivate = (path: string): string => path.replace(/^\/private(?=\/tmp(?:\/|$))/, '');

/**
 * The names of what GoodVibes itself makes there, for a pattern of any kind: short ways to the folders of sessions, and folders
 * for sockets of its own. All else of its own lies in `TMPDIR`, which can be `/tmp` too. The folders for tmux aren't among them,
 * since commands use those.
 */
export const ofGoodVibes = (): string =>
  (withoutPrivate(tmpdir()) === TMP ? '((gv|agy)-[^/]*|goodvibes-([^t]|t[^m])[^/]*)' : `gv-(${'[0-9a-f]'.repeat(8)}|(git|ssh)-[^/]*)`);
const isOfGoodVibes = (name: string): boolean => new RegExp(`^${ofGoodVibes()}$`).test(name);

interface Run {
  /** What it is known by (see "mac-process-tree.ts"). */
  readonly id: string;
  /** That of its session. */
  readonly folder: string;
  /** What its text names. */
  readonly names: ReadonlySet<string>;
  readonly closed: ReadonlySet<string>;
  /** The folder in `/tmp` for the sockets of tmux, where the one of its session has too long a path for them. */
  readonly tmux: string | undefined;
}

interface Entry {
  /** Tells it from a later one of the same name. Empty where nobody needs to know. */
  readonly id: string;
  /** The folders of the sessions whose commands have made it. */
  readonly owners: Set<string>;
}

const running = new Set<Run>();
/** Those that have ended and had left something running at the last look, with its processes. They may still make what is named. */
const left = new Map<Run, readonly number[]>();
/** All that is in `/tmp`, as it was at the last look. */
let entries = new Map<string, Entry>();
/** The sessions whose lists were read. */
const read = new Set<string>();

const tmuxSocketIn = (place: string): string => join(place, `tmux-${process.getuid?.() ?? 0}`, 'default');

function ifPossible(act: () => void): void {
  try {
    act();
  } catch {
    // It stays as it is.
  }
}

function idOf(name: string): string {
  const st = lstatSync(join(TMP, name), { bigint: true, throwIfNoEntry: false });
  return st ? String(st.ino) : '';
}

const foldersOf = (runs: readonly Run[]): Set<string> => new Set(runs.map(({ folder }) => folder));

/** Whose something is that has come up since the last look. `before` are those who had something of that name until then. */
function ownersOf(name: string, before: ReadonlySet<string>): Set<string> {
  if (isOfGoodVibes(name)) return new Set();
  const byName = [...running, ...left.keys()].filter(({ names, closed }) => names.has(name) && !closed.has(name));
  if (byName.length > 0) return foldersOf(byName);
  const could = [...running].filter(({ closed }) => !closed.has(name));
  const again = could.filter(({ folder }) => before.has(folder));
  return foldersOf(again.length > 0 ? again : could);
}

/** Notes that something belongs to these sessions. */
function noted(name: string, owners: Set<string>): Entry {
  const id = owners.size > 0 ? idOf(name) : '';
  for (const folder of owners) {
    try {
      // The line before it may have been cut off.
      appendFileSync(join(folder, LIST), `\n${JSON.stringify([id, name])}\n`, { mode: 0o600 });
    } catch {
      // The session has been deleted.
    }
  }
  return { id, owners };
}

/** Throws when nobody can say what is there. */
function look(): void {
  const before = entries;
  const names = readdirSync(TMP);
  entries = new Map();
  for (const name of names) {
    const known = before.get(name);
    const isSame = known !== undefined && (known.owners.size === 0 || known.id === idOf(name));
    entries.set(name, isSame ? known : noted(name, ownersOf(name, known?.owners ?? new Set())));
  }
  for (const [run, pids] of left) noteLeft(run, pids);
}

function noteLeft(run: Run, before?: readonly number[]): void {
  const pids = runningIn(run.id, before);
  if (pids.length > 0) {
    left.set(run, pids);
    return;
  }
  left.delete(run);
  if (run.tmux !== undefined && ![...running, ...left.keys()].some(({ folder }) => folder === run.folder)) removeTmuxFolder(run.tmux);
}

/** What the session had there before GoodVibes was started. */
function readList(folder: string): void {
  if (read.has(folder)) return;
  read.add(folder);
  let lines: readonly string[] = [];
  try {
    lines = readFileSync(join(folder, LIST), 'utf8').split('\n').filter(Boolean);
  } catch {
    // It had nothing.
  }
  for (const line of lines) {
    try {
      const [id, name]: readonly unknown[] = JSON.parse(line);
      if (typeof id !== 'string' || typeof name !== 'string' || id === '' || idOf(name) !== id) continue;
      const owners = entries.get(name)?.owners ?? new Set<string>();
      entries.set(name, { id, owners: owners.add(folder) });
    } catch {
      // GoodVibes was stopped while it wrote this line.
    }
  }
}

/**
 * Where a command finds the sockets of tmux, which doesn't go by `TMPDIR`: the person's own one if that is running, unless the
 * session has started one. By the usual name, the person's next terminal would be in the sandbox of the command.
 */
function placeForTmux(folder: string, tmp: string): string | undefined {
  // No path to a socket is longer than 103 bytes.
  const isShort = Buffer.byteLength(tmuxSocketIn(tmp)) < 104;
  const place = isShort ? tmp : tmuxFolder(folder);
  if (listensOnMac(tmuxSocketIn(process.env['TMUX_TMPDIR'] || TMP)) && !listensOnMac(tmuxSocketIn(place))) return undefined;
  if (!isShort) ifPossible(() => mkdirSync(place, { mode: 0o700 }));
  return place;
}

/** The folder for tmux in `/tmp` is there as long as something of its session runs. A server that listens somewhere else in it keeps it too. */
function removeTmuxFolder(place: string): void {
  const socket = tmuxSocketIn(place);
  if (listensOnMac(socket)) return;
  ifPossible(() => unlinkSync(socket));
  ifPossible(() => rmdirSync(dirname(socket)));
  ifPossible(() => rmdirSync(place));
}

export interface TmpOnMac {
  /** The names in `/tmp` that belong to something else. */
  readonly closed: ReadonlySet<string>;
  readonly env: Readonly<Record<string, string>>;
  /** To be called when the command starts. What it gives back is to be called when the command has ended. */
  readonly begin: () => () => void;
  /** What to tell about the output of a command that wanted to use one of these names. */
  readonly explain: (said: string) => readonly string[];
}

/**
 * For the command with this id, of the session with this folder. `tmp` is its folder for temporary files, and `shown` are the
 * folders that it may use for other reasons. Undefined when `/tmp` can't be listed.
 */
export function tmpOnMac(id: string, folder: string, tmp: string, shown: readonly string[], command: readonly string[]): TmpOnMac | undefined {
  try {
    look();
  } catch {
    return undefined;
  }
  readList(folder);
  const names = new Set([...command.join(' ').matchAll(NAMED)].flatMap(([, name]) => name ?? []));
  const isOurs = (name: string): boolean => entries.get(name)?.owners.has(folder) === true;
  // A command of another session may be about to make what both name.
  const reserved = [...running].flatMap((run) => (run.folder === folder ? [] : [...names].filter((name) => run.names.has(name) && !run.closed.has(name))));
  const forTmux = placeForTmux(folder, tmp);
  const tmux = forTmux === tmp ? undefined : forTmux;
  const closed = new Set([...entries.keys(), ...reserved].filter((name) => !isOurs(name) && join(TMP, name) !== tmux));
  // It has just been made, and is no other session's.
  if (tmux !== undefined && !entries.has(basename(tmux))) entries.set(basename(tmux), { id: '', owners: new Set() });
  return {
    closed,
    env: forTmux === undefined ? {} : { TMUX_TMPDIR: forTmux },
    begin: () => {
      const run: Run = { id, folder, names, closed, tmux };
      running.add(run);
      return () => {
        if (!running.has(run)) return;
        try {
          look();
        } catch {
          // Then the next look tells.
        }
        running.delete(run);
        if (names.size > 0 || tmux !== undefined) noteLeft(run);
      };
    },
    explain: (said) => {
      if (!said.includes(`${TMP}/`)) return [];
      const refused = said.split('\n').flatMap((line) => refusedIn(line)?.names.flat() ?? []).map(withoutPrivate).flatMap((path) => {
        const [at = '', name = ''] = /^\/tmp\/+([^/]+)/.exec(path) ?? [];
        return at && (closed.has(name) || isOfGoodVibes(name)) && !shown.some((each) => isPathAtOrInside(path, withoutPrivate(each))) ? [join(TMP, name)] : [];
      });
      return noteOnNames([...new Set(refused)], OTHERS_IN_TMP);
    },
  };
}
