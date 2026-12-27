import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { sep } from 'node:path';
import { WITHOUT_LINKS } from './git-dir.ts';
import { openFolder, type HeldFolder } from './held-folder.ts';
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
}

interface Contents {
  /** The last change. Unlike the other time, nobody can set it. */
  readonly changed: string;
  readonly isCertain: boolean;
  readonly folders: readonly Buffer[];
  readonly links: readonly Link[];
}

/** What was in each folder the last time: most don't change from one command to the next. */
const known = new Map<string, Contents>();
const MAX_KNOWN = 10_000;

function linkAt(path: Buffer, name: Buffer): Link | undefined {
  const st = lstatSync(joined(path, name), { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return undefined;
  const to = readlinkSync(joined(path, name));
  return { name, to, id: `${st.dev}:${st.ino}:${to}` };
}

/** Nothing if it is no folder. */
function contentsOf(path: Buffer): Contents | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return undefined;
  const key = keyOf(path);
  const changed = `${st.dev}:${st.ino}:${st.ctimeMs}`;
  const last = known.get(key);
  if (last?.isCertain && last.changed === changed) return last;
  const isCertain = Date.now() - st.ctimeMs > SAME_TIME_MS;
  const entries = readdirSync(path, { withFileTypes: true });
  // A name that isn't UTF-8 only comes whole without what it is.
  const isWhole = !entries.some(({ name }) => name.includes('\uFFFD'));
  const names = isWhole ? [] : readdirSync(path, { encoding: 'buffer' }).map((name) => Buffer.from(name));
  const contents = {
    changed,
    isCertain,
    folders: isWhole
      ? entries.flatMap((entry) => (entry.isDirectory() ? [Buffer.from(entry.name)] : []))
      : names.filter((name) => lstatSync(joined(path, name), { throwIfNoEntry: false })?.isDirectory()),
    links: (isWhole ? entries.flatMap((entry) => (entry.isSymbolicLink() ? [Buffer.from(entry.name)] : [])) : names).flatMap((name) => linkAt(path, name) ?? []),
  };
  if (known.size >= MAX_KNOWN) known.clear();
  known.set(key, contents);
  return contents;
}

/**
 * Git folders outside the project in which nothing keeps a command from making links where Git writes to a file (see
 * `WITHOUT_LINKS`). So GoodVibes looks there while the command runs and when it has ended, and takes away each link that
 * was not there before.
 *
 * On macOS and on Linux before 5.9, that is all of a Git folder: a folder with a link in it can be moved there. Elsewhere it
 * is only `objects`, which is open to the command as a whole.
 */
export class GitLinks {
  private readonly gitFolders = new Set<string>();
  private readonly before = new Set<string>();
  /** The person had closed these, so nobody knows which links in them are new. */
  private readonly closed = new Set<string>();
  /** Each once: a link that lies in a folder of the command's own can come back to Git's when the command ends. */
  private readonly notes = new Set<string>();
  private readonly failed = new Map<string, unknown>();

  constructor(gitFolders: readonly string[], private readonly onlyObjects: boolean) {
    for (const path of gitFolders) this.add(path);
  }

  /** Notes what is there. Also for one that the command turns out to use while it runs. */
  add(gitFolder: string): void {
    if (this.gitFolders.has(gitFolder)) return;
    this.gitFolders.add(gitFolder);
    const note = (path: Buffer, isDeep: boolean): void => {
      try {
        const contents = contentsOf(path);
        for (const { id } of contents?.links ?? []) this.before.add(id);
        if (isDeep) for (const name of contents?.folders ?? []) note(joined(path, name), true);
      } catch (err) {
        // Otherwise another program has just deleted something there.
        if (isRefused(err)) this.closed.add(keyOf(path));
      }
    };
    this.eachPlace(gitFolder, note);
  }

  /** Whether a folder is one of these Git folders, or lies in one. */
  isAbout(folder: string): boolean {
    return [...this.gitFolders].some((git) => isPathAtOrInside(folder, git));
  }

  /** For the next start, if GoodVibes ends before the command. */
  toText(): string {
    return JSON.stringify([this.onlyObjects, [...this.gitFolders], [...this.before], [...this.closed]]);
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

  private eachPlace(gitFolder: string, look: (path: Buffer, isDeep: boolean, stays: Stays) => void): void {
    const git = Buffer.from(gitFolder);
    for (const name of IN_OBJECTS) look(joined(git, name), false, 'none');
    if (this.onlyObjects) return;
    const trees = joined(git, 'worktrees');
    look(trees, false, 'none');
    const ofTrees = known.get(keyOf(trees))?.folders ?? [];
    for (const folder of [git, ...ofTrees.map((name) => joined(trees, name))]) {
      look(folder, false, 'branches');
      for (const name of WITHOUT_LINKS) look(joined(folder, name), true, name === 'refs' ? 'branches' : 'none');
    }
  }

  look(): void {
    this.failed.clear();
    for (const path of this.gitFolders) this.eachPlace(path, (...place) => this.lookIn(...place));
  }

  /** The command can have closed a folder with a link in it, and the next one could open it again. */
  private lookIn(path: Buffer, isDeep: boolean, stays: Stays): void {
    if (this.closed.has(keyOf(path))) return;
    try {
      try {
        this.lookAt(path, isDeep, stays);
      } catch (err) {
        if (!isRefused(err)) throw err;
        const cut = path.lastIndexOf(sep);
        const name = path.subarray(cut + 1);
        changeIn(path.subarray(0, cut), (above) => {
          const { mode } = lstatSync(path);
          if ((mode & OWNER) === OWNER) throw err;
          above.openUp(name);
          try {
            this.lookAt(path, isDeep, stays);
          } finally {
            above.chmod(name, mode & 0o7777);
          }
        });
      }
    } catch (err) {
      try {
        // Git may just have deleted it.
        if (!lstatSync(path, { throwIfNoEntry: false })) return;
      } catch {
        // A folder above it is closed.
      }
      this.failed.set(path.toString(), err);
    }
  }

  private lookAt(path: Buffer, isDeep: boolean, stays: Stays): void {
    const contents = contentsOf(path);
    if (!contents) return;
    for (const { name, to, id } of contents.links) {
      if (this.before.has(id) || (stays === 'branches' && LEADS_TO_BRANCH.test(to))) continue;
      changeIn(path, (folder) => {
        if (folder.has(name)) folder.remove(name);
      });
      this.notes.add(`${joined(path, name).toString()} was deleted: it was a link to ${to}, and Git would write there.`);
    }
    if (isDeep) for (const name of contents.folders) this.lookIn(joined(path, name), true, stays);
  }

  /** Call it once the command has ended. Returns what the person or the model should know. */
  finish(): readonly string[] {
    this.look();
    const notes = [...this.notes];
    this.notes.clear();
    return [...notes, ...[...this.failed].map(([path, err]) =>
      `GoodVibes could not look for links in ${path} (${err instanceof Error ? err.message : String(err)}). If this command has made one there, Git writes to what it leads to.`)];
  }
}
