import { lstatSync, readdirSync, readFileSync, readlinkSync, type Stats } from 'node:fs';
import { sep } from 'node:path';
import { WITHOUT_LINKS } from './git-dir.ts';
import { openFolder, type HeldFolder } from './held-folder.ts';
import { Pace, STEP_MS } from './pace.ts';
import { isPathAtOrInside } from './paths.ts';
import { isRefused, OWNER } from './rights.ts';

/** The clock of a disk is a little behind, and says the same for a few milliseconds. */
const SAME_TIME_MS = 50;
/** Where in `objects` Git uses names that don't come from what is in a file. */
const IN_OBJECTS = ['objects', 'objects/pack', 'objects/info', 'objects/info/commit-graphs'];

/** Which new links stay in a folder: none, or those that Git itself makes to have a name lead to a branch, where it is set so. */
type Stays = 'none' | 'branches';
const LEADS_TO_BRANCH = /^refs\/(?!(?:.*\/)?\.\.(?:\/|$))/s;

const joined = (folder: Buffer, name: string | Buffer): Buffer => Buffer.concat([folder, Buffer.from(sep), Buffer.from(name)]);
/** Names don't have to be UTF-8. */
const keyOf = (path: Buffer): string => path.toString('latin1');

function changeIn(path: Buffer, act: (folder: HeldFolder) => void): void {
  const folder = openFolder(path);
  try {
    act(folder);
  } finally {
    folder.close();
  }
}

interface Link {
  readonly name: Buffer;
  readonly to: string;
  /** The same link under another name is still the same. */
  readonly id: string;
  /** Its last change. A new name is one too. */
  readonly ctimeMs: number;
}

interface Contents {
  readonly path: Buffer;
  readonly dev: number;
  readonly ino: number;
  /** The last change. Unlike the other time, nobody can set it. */
  readonly ctimeMs: number;
  readonly isCertain: boolean;
  readonly folders: readonly (string | Buffer)[];
  readonly links: readonly Link[];
}

const isAsBefore = ({ dev, ino, ctimeMs }: Contents, now: Stats | undefined): boolean => now?.dev === dev && now.ino === ino && now.ctimeMs === ctimeMs;

/** What was found in a Git folder the last time: most don't change from one command to the next. */
interface Seen {
  /** Every folder that was looked into, and the links in all of them. */
  readonly folders: ReadonlyMap<string, Contents>;
  readonly links: readonly string[];
  readonly onlyObjects: boolean;
  /** Whether nothing can be new in the Git folder as long as none of these changes. */
  readonly isWhole: boolean;
}

/** By the Git folder. The one that was looked through last comes last. */
const known = new Map<string, Seen>();
/** How many folders there are in all of them, and how many at most. */
let count = 0;
const MAX_KNOWN = 100_000;

function keep(gitFolder: string, seen: Seen): void {
  count += seen.folders.size - (known.get(gitFolder)?.folders.size ?? 0);
  known.delete(gitFolder);
  known.set(gitFolder, seen);
  for (const [oldest, { folders }] of known) {
    if (count <= MAX_KNOWN || oldest === gitFolder) return;
    count -= folders.size;
    known.delete(oldest);
  }
}

/** Whether nothing has changed there since. */
function isUnchanged({ folders, isWhole }: Seen): boolean {
  if (!isWhole) return false;
  try {
    for (const contents of folders.values()) if (!isAsBefore(contents, lstatSync(contents.path, { throwIfNoEntry: false }))) return false;
    return true;
  } catch {
    // The command has closed one.
    return false;
  }
}

function linkAt(path: Buffer, name: Buffer): Link | undefined {
  const st = lstatSync(joined(path, name), { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return undefined;
  const to = readlinkSync(joined(path, name));
  return { name, to, id: `${st.dev}:${st.ino}:${to}`, ctimeMs: st.ctimeMs };
}

/** Nothing if it is no folder. `last` is what was there the last time. */
function contentsOf(path: Buffer, last: Contents | undefined): Contents | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return undefined;
  if (last?.isCertain && isAsBefore(last, st)) return last;
  const { dev, ino, ctimeMs } = st;
  const isCertain = Date.now() - ctimeMs > SAME_TIME_MS;
  const entries = readdirSync(path, { withFileTypes: true });
  // A name that isn't UTF-8 only comes whole without what it is.
  const isWhole = !entries.some(({ name }) => name.includes('\uFFFD'));
  const names = isWhole ? [] : readdirSync(path, { encoding: 'buffer' }).map((name) => Buffer.from(name));
  return {
    path,
    dev,
    ino,
    ctimeMs,
    isCertain,
    folders: isWhole
      ? entries.flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
      : names.filter((name) => lstatSync(joined(path, name), { throwIfNoEntry: false })?.isDirectory()),
    links: (isWhole ? entries.flatMap((entry) => (entry.isSymbolicLink() ? [Buffer.from(entry.name)] : [])) : names).flatMap((name) => linkAt(path, name) ?? []),
  };
}

type Look = (path: Buffer, isDeep: boolean, stays: Stays) => Contents | undefined;

/** One look at all folders of a Git folder. */
interface Round {
  readonly contentsAt: (path: Buffer) => Contents | undefined;
  /** As in `Seen`. */
  isWhole: boolean;
}

/** The time that a disk says, for its number. */
export interface DiskTime {
  readonly dev: number;
  readonly ms: number;
}

/**
 * Git folders outside the project in which nothing keeps a command from making links where Git writes to a file (see
 * `WITHOUT_LINKS`). So GoodVibes looks there while the command runs and when it has ended, and takes away each link that
 * was not there before.
 *
 * On macOS and on Linux before 5.9, that is all of a Git folder: a folder with a link in it can be moved there. Elsewhere it
 * is only `objects`, which is open to the command as a whole.
 *
 * A repository can have thousands of submodules. A command waits for a look at them only for a moment: what was found in one
 * after the last command is taken for what is there now, and what somebody has changed before this command began is told by
 * its time. While the command runs, everything else goes on between a few of them and the next ones.
 */
export class GitLinks {
  private readonly gitFolders = new Set<string>();
  /** Those of submodules, and whose turn it is. */
  private readonly submodules: string[] = [];
  private turn = 0;
  /** How many still have their turn in this look. */
  private left = 0;
  /** For the ones that nobody has looked at for this command yet: what was found there the last time. */
  private readonly unseen = new Map<string, Seen>();
  private readonly before = new Set<string>();
  /** The person had closed these, so nobody knows which links in them are new. */
  private readonly closed = new Set<string>();
  /** Each once: a link that lies in a folder of the command's own can come back to Git's when the command ends. */
  private readonly notes = new Set<string>();
  /** By the Git folder. */
  private readonly failed = new Map<string, readonly (readonly [path: string, err: unknown])[]>();

  /** `began`: the time of the disk that the submodules lie on, before the command can do anything there. */
  constructor(gitFolders: readonly string[], private readonly onlyObjects: boolean, submodules: readonly string[] = [], private readonly began?: DiskTime | undefined) {
    for (const path of gitFolders) this.add(path);
    const since = performance.now();
    for (const path of submodules) {
      this.submodules.push(path);
      const seen = performance.now() - since < STEP_MS ? undefined : this.lastSeen(path);
      if (seen?.isWhole && began && [...seen.folders.values()].every(({ dev }) => dev === began.dev)) {
        this.unseen.set(path, seen);
        this.takeForOld(seen);
      } else this.note(path);
    }
  }

  private lastSeen(gitFolder: string): Seen | undefined {
    const seen = known.get(gitFolder);
    return seen?.onlyObjects === this.onlyObjects ? seen : undefined;
  }

  /** Notes what is there. Also for one that the command turns out to use while it runs. */
  add(gitFolder: string): void {
    if (this.gitFolders.has(gitFolder)) return;
    this.gitFolders.add(gitFolder);
    this.note(gitFolder);
  }

  private note(gitFolder: string): void {
    this.lookThrough(gitFolder, (round) => {
      const note = (path: Buffer, isDeep: boolean): Contents | undefined => {
        try {
          const contents = round.contentsAt(path);
          if (isDeep) for (const name of contents?.folders ?? []) note(joined(path, name), true);
          return contents;
        } catch (err) {
          // Otherwise another program has just deleted something there.
          if (isRefused(err)) this.closed.add(keyOf(path));
          round.isWhole = false;
          return undefined;
        }
      };
      return note;
    });
    const seen = this.lastSeen(gitFolder);
    if (seen) this.takeForOld(seen);
  }

  private takeForOld({ links }: Seen): void {
    for (const id of links) this.before.add(id);
  }

  /** Whether a folder is one of these Git folders, or lies in one. */
  isAbout(folder: string): boolean {
    return [...this.gitFolders].some((git) => isPathAtOrInside(folder, git));
  }

  /** For the next start, if GoodVibes ends before the command. */
  toText(): string {
    return JSON.stringify([this.onlyObjects, [...this.gitFolders, ...this.submodules], [...this.before], [...this.closed]]);
  }

  static abandoned(file: string): GitLinks | undefined {
    try {
      const noted: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(noted)) return undefined;
      const [onlyObjects, ...lists]: readonly unknown[] = noted;
      const [gitFolders = [], before = [], closed = []] = lists.map((list) => (Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : []));
      const links = new GitLinks([], onlyObjects === true);
      for (const path of gitFolders) links.gitFolders.add(path);
      for (const id of before) links.before.add(id);
      for (const path of closed) links.closed.add(path);
      return links;
    } catch {
      return undefined;
    }
  }

  /** Looks into every folder of a Git folder where there can be a link, unless none of them has changed. */
  private lookThrough(gitFolder: string, lookIn: (round: Round) => Look): void {
    const last = this.lastSeen(gitFolder);
    // One that was there when a later command began can come from this one.
    if (last && isUnchanged(last) && last.links.every((id) => this.before.has(id))) return;
    const folders = new Map<string, Contents>();
    const round: Round = {
      isWhole: true,
      contentsAt: (path) => {
        const contents = contentsOf(path, last?.folders.get(keyOf(path)));
        if (contents) folders.set(keyOf(path), contents);
        if (contents && !contents.isCertain) round.isWhole = false;
        return contents;
      },
    };
    this.eachPlace(gitFolder, lookIn(round));
    const links = [...folders.values()].flatMap((contents) => contents.links.map(({ id }) => id));
    keep(gitFolder, { folders, links, onlyObjects: this.onlyObjects, isWhole: round.isWhole });
  }

  private eachPlace(gitFolder: string, look: Look): void {
    const git = Buffer.from(gitFolder);
    for (const name of IN_OBJECTS) look(joined(git, name), false, 'none');
    if (this.onlyObjects) return;
    const trees = joined(git, 'worktrees');
    const ofTrees = look(trees, false, 'none')?.folders ?? [];
    for (const folder of [git, ...ofTrees.map((name) => joined(trees, name))]) {
      look(folder, false, 'branches');
      for (const name of WITHOUT_LINKS) look(joined(folder, name), true, name === 'refs' ? 'branches' : 'none');
    }
  }

  /** While the command runs. Every submodule has its turn, or half of them where that takes more than one step. */
  look(): void {
    for (const path of this.gitFolders) this.lookAtAll(path);
    const isGoingOn = this.left > 0;
    this.left = this.submodules.length;
    if (!isGoingOn) void this.lookInTurn();
  }

  private async lookInTurn(): Promise<void> {
    const pace = new Pace();
    for (; this.left > 0; this.left -= 1) {
      this.lookAtAll(this.submodules[this.turn] ?? '');
      this.turn = (this.turn + 1) % this.submodules.length;
      if (!pace.isDue()) continue;
      if (this.left <= this.submodules.length / 2) this.left = 0;
      else await pace.rest();
    }
  }

  private lookAtAll(gitFolder: string): void {
    this.failed.delete(gitFolder);
    this.lookThrough(gitFolder, (round) => (path, isDeep, stays) => this.lookIn(gitFolder, round, path, isDeep, stays));
    this.unseen.delete(gitFolder);
  }

  /** The command can have closed a folder with a link in it, and the next one could open it again. */
  private lookIn(gitFolder: string, round: Round, path: Buffer, isDeep: boolean, stays: Stays): Contents | undefined {
    if (this.closed.has(keyOf(path))) {
      round.isWhole = false;
      return undefined;
    }
    let contents: Contents | undefined;
    const lookAt = (): void => {
      contents = this.withoutNewLinks(gitFolder, round, path, stays);
      if (isDeep) for (const name of contents?.folders ?? []) this.lookIn(gitFolder, round, joined(path, name), true, stays);
    };
    try {
      try {
        lookAt();
      } catch (err) {
        if (!isRefused(err)) throw err;
        const cut = path.lastIndexOf(sep);
        const name = path.subarray(cut + 1);
        changeIn(path.subarray(0, cut), (above) => {
          const { mode } = lstatSync(path);
          if ((mode & OWNER) === OWNER) throw err;
          above.openUp(name);
          try {
            lookAt();
          } finally {
            above.chmod(name, mode & 0o7777);
          }
        });
      }
    } catch (err) {
      round.isWhole = false;
      try {
        // Git may just have deleted it.
        if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
      } catch {
        // A folder above it is closed.
      }
      this.failed.set(gitFolder, [...(this.failed.get(gitFolder) ?? []), [path.toString(), err]]);
    }
    return contents;
  }

  /** Takes the new links in a folder away. */
  private withoutNewLinks(gitFolder: string, round: Round, path: Buffer, stays: Stays): Contents | undefined {
    const contents = round.contentsAt(path);
    if (!contents || contents.links.length === 0) return contents;
    const seen = this.unseen.get(gitFolder);
    const last = seen?.folders.get(keyOf(path));
    // Whether the folder has stood here since before the command. It could have moved one here, with older links in it.
    const began = seen && this.began ? this.began.ms : -Infinity;
    const isOldPlace = contents.ctimeMs < began || (last?.dev === contents.dev && last.ino === contents.ino);
    for (const { name, to, id, ctimeMs } of contents.links) {
      if (isOldPlace && ctimeMs < began) this.before.add(id);
      if (this.before.has(id) || (stays === 'branches' && LEADS_TO_BRANCH.test(to))) continue;
      changeIn(path, (folder) => {
        if (folder.has(name)) folder.remove(name);
      });
      this.notes.add(`${joined(path, name).toString()} was deleted: it was a link to ${to}, and Git would write there.`);
    }
    return contents;
  }

  /** Call it once the command has ended. Returns what the person or the model should know. */
  finish(): readonly string[] {
    this.left = 0;
    for (const path of [...this.gitFolders, ...this.submodules]) this.lookAtAll(path);
    const notes = [...this.notes];
    this.notes.clear();
    return [...notes, ...[...this.failed.values()].flat().map(([path, err]) =>
      `GoodVibes could not look for links in ${path} (${err instanceof Error ? err.message : String(err)}). If this command has made one there, Git writes to what it leads to.`)];
  }
}
