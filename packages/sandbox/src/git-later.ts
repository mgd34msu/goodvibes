import { mkdirSync, rmdirSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  /** Empty folders that were missing in the ones of submodules. */
  private readonly needed: (readonly [real: string, name: string])[] = [];
  /** Lets the `git` of the command know about one. */
  tell: ((copy: GitFolderCopy) => void) | undefined;

  /**
   * `first`: the number of the first one. `alone`: Landlock gives a command no right to a folder that comes later. So they are there
   * from the start then, still empty, and in each submodule the folders with these names.
   */
  constructor(
    private readonly dir: string,
    submodules: readonly Submodule[],
    first: number,
    private readonly alone: readonly string[] | null,
    private readonly onNew: (copy: GitFolderCopy, git: Submodule) => void,
  ) {
    this.all = new Map(submodules.map((git, i) => [git.path, { git, index: first + i }]));
    if (alone === null) return;
    for (const { git, index } of this.all.values()) {
      mkdirSync(folderOfCopy(dir, index), { mode: 0o700 });
      for (const name of alone) if (!git.folders.includes(name)) this.makeIn(git.path, name);
    }
  }

  private makeIn(real: string, name: string): void {
    try {
      const folder = openFolder(real);
      try {
        if (folder.has(name)) return;
        folder.folder(name, 'make').close();
        this.needed.push([real, name]);
      } finally {
        folder.close();
      }
    } catch {
      // A Git that needs it says so.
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
    for (const [real, name] of this.needed.splice(0)) {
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
