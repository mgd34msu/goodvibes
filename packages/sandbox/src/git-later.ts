import { mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { GIT_COMMAND_FOLDER, GitFolderCopy } from './git-command.ts';
import { folderOfCopy, GitSettingsCopy } from './git-settings.ts';
import { openFolder } from './held-folder.ts';
import { removeIfPossible } from './rights.ts';
import { closedNamesIn, type Submodule } from './worktree-git.ts';

/**
 * The second folders (see `git-command.ts`) of submodules. A repository can have thousands, and to make one for each before every
 * command would take seconds. So a submodule gets its own as soon as a Git is about to change something in it: the `git` of the
 * command asks for it, and waits like every Git until GoodVibes has read that (see `git-reports.ts`).
 */
export class LaterGitFolders {
  private readonly all: ReadonlyMap<string, { readonly git: Submodule; readonly index: number }>;
  /** Null for one that couldn't be made. */
  private readonly made = new Map<string, GitFolderCopy | null>();
  private readonly told = new Set<GitFolderCopy>();
  /** Folders that are missing in the ones of submodules. Once `begin` was called, those of them that were made, still empty. */
  private needed: readonly (readonly [real: string, name: string])[] = [];
  /** Lets the `git` of the command know about one. */
  tell: ((copy: GitFolderCopy) => void) | undefined;

  /**
   * `first`: the number of the first one. `alone`: Landlock gives a command no right to a folder that comes later. So they are there
   * from the start then (`begin`), still empty, and in each submodule the folders with these names.
   */
  constructor(
    private readonly dir: string,
    submodules: readonly Submodule[],
    first: number,
    private readonly alone: readonly string[] | null,
    private readonly onNew: (copy: GitFolderCopy, git: Submodule) => void,
  ) {
    this.all = new Map(submodules.map((git, i) => [git.path, { git, index: first + i }]));
    if (alone) this.needed = submodules.flatMap((git) => alone.flatMap((name) => (git.folders.includes(name) ? [] : [[git.path, name] as const])));
  }

  /** What `begin` makes in submodules, for the next start if GoodVibes ends before the command. Undefined if that is nothing. */
  toText(): string | undefined {
    return this.needed.length === 0 ? undefined : JSON.stringify(this.needed);
  }

  static abandoned(file: string): LaterGitFolders | undefined {
    try {
      const noted: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(noted)) return undefined;
      const left = new LaterGitFolders(dirname(file), [], 0, null, () => {});
      left.needed = noted.flatMap((one: unknown) => {
        const [real, name]: readonly unknown[] = Array.isArray(one) ? one : [];
        return typeof real === 'string' && typeof name === 'string' ? [[real, name] as const] : [];
      });
      return left;
    } catch {
      return undefined;
    }
  }

  begin(): void {
    if (this.alone === null) return;
    for (const { index } of this.all.values()) mkdirSync(folderOfCopy(this.dir, index), { mode: 0o700 });
    this.needed = this.needed.filter(([real, name]) => this.makeIn(real, name));
  }

  private makeIn(real: string, name: string): boolean {
    try {
      const folder = openFolder(real);
      try {
        if (folder.has(name)) return false;
        folder.folder(name, 'make').close();
        return true;
      } finally {
        folder.close();
      }
    } catch {
      // A Git that needs it says so.
      return false;
    }
  }

  /** The names of those that are there from the start, in the folder of the command. */
  get names(): readonly string[] {
    return this.alone === null ? [] : [...this.all.values()].map(({ index }) => basename(folderOfCopy(this.dir, index)));
  }

  /** The Git folders of the repositories that these submodules belong to. */
  get projects(): readonly string[] {
    return [...new Set([...this.all.values()].map(({ git }) => git.project))];
  }

  get submodules(): readonly Submodule[] {
    return [...this.all.values()].map(({ git }) => git);
  }

  /** Whether one of these submodules has this Git folder. */
  has(real: string): boolean {
    return this.all.has(real);
  }

  settingsOf(real: string): GitSettingsCopy | undefined {
    return this.folderFor(real)?.settings;
  }

  /** The one of the submodule with this Git folder. Null if it is none of these. */
  private folderFor(real: string): GitFolderCopy | null {
    const known = this.made.get(real);
    if (known !== undefined) return known;
    const { git, index } = this.all.get(real) ?? {};
    if (!git || index === undefined) return null;
    // Its hooks lie where the command can read everything already.
    const hooks = join(this.dir, GIT_COMMAND_FOLDER, `second-hooks-${index}`);
    const copy = new GitFolderCopy(new GitSettingsCopy(this.dir, index, join(real, 'config'), this.alone !== null), real, closedNamesIn(git), git.top, hooks);
    let isThere = false;
    try {
      isThere = copy.begin(this.alone !== null);
    } catch {
      // The command has put something there before, or closed the submodule. Its Git gets the error of the real folder.
    }
    this.made.set(real, isThere ? copy : null);
    if (isThere) this.onNew(copy, git);
    else {
      copy.files?.leave();
      copy.settings.remove();
    }
    return isThere ? copy : null;
  }

  /** For a Git that asks for it. */
  answer(real: string): void {
    const copy = this.folderFor(real);
    if (!copy || this.told.has(copy)) return;
    this.told.add(copy);
    this.tell?.(copy);
  }

  /** Once the command has ended. */
  finish(): readonly string[] {
    const made = this.needed;
    this.needed = [];
    for (const [real, name] of made) {
      try {
        const folder = openFolder(real);
        try {
          folder.removeEmpty(name);
        } finally {
          folder.close();
        }
      } catch {
        // There is something in it now.
      }
    }
    return [];
  }

  /** Takes the empty ones away. What has become of the others is known by `GitFolderCopy`. */
  remove(): void {
    if (this.alone === null) return;
    for (const [real, { index }] of this.all) {
      if (this.made.get(real)) continue;
      const folder = folderOfCopy(this.dir, index);
      try {
        rmdirSync(folder);
      } catch {
        removeIfPossible(folder);
      }
    }
  }
}
