import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { exchangePaths } from './atomic-path-swap.ts';
import { GitFiles, isGitAtWork, OpenedFolder, type GitPlaces, type GitUse } from './git-files.ts';
import { FIND_COMMAND, findSettings, FORGET_COPY, hooksFindGit, type HooksThatFindGit, lfsThatFindsGit, putFirst, TAKE_BACK, TELL, WITH_HOOKS, withHooks } from './git-config-discovery.ts';
import { lineFor } from './git-identity.ts';
import { calledByGit, filesForSubmodules, PROGRAMS, worksInSubmodules } from './git-in-submodules.ts';
import type { LaterGitFolders } from './git-lazy-folders.ts';
import { lastingGitFolder } from './lasting-git.ts';
import { ASKS, BY_NAME, BY_NAME_AS_IT_IS, calledAs, type Gate, REPORTS, type GitPush, type GitReports, type GitWatcher } from './git-reports.ts';
import { askGit, askGitIn, GitSettingsCopy, readFileAt } from './git-settings.ts';
import { BY_VARIABLE, STEPS_VARIABLE, type GitSteps, type LandlockRights } from './git-landlock-steps.ts';
import { openFolder, type HeldFolder } from './folder-handle.ts';
import { moveBeside, moveBetween, savedBeside } from './safe-move.ts';
import { doAtOnce, type Steps } from './cooperative-scheduling.ts';
import { isPathEqual } from './paths.ts';
import { openForOwner, OWNER } from './file-permission-repair.ts';
import { coreSetting, folderOfGitFolder, hasSeparateSettings, hooksPathOf } from './worktree-git.ts';

/**
 * Git for a command on macOS, where nothing can be mounted in the place of a repository's settings, and nobody can do for
 * the command what it isn't allowed to. The same goes for Landlock on a computer where its helper doesn't run, and for bubblewrap
 * where the system lets nobody mount anything in its sandbox, as on Ubuntu since 26.04.
 *
 * The settings are closed there, and Git saves which remote branch belongs to a branch in no other place than the folder
 * a repository has its settings in. So for each repository there is a second one of these folders: links to everything in
 * the real one, and the copy of the settings that `GitSettingsCopy` saves from. A small `git` stands before the real one
 * on `PATH` and names that folder in `GIT_COMMON_DIR`, but only where Git reads or saves what belongs to a branch, and
 * only for these repositories: Git takes the variable for whatever repository it works in, so what it starts itself must
 * not get it. That is why hooks are called without it too.
 *
 * With Landlock alone no file can be made in the real folder either, because there are closed ones in it. There a Git that
 * changes something works in the second folder altogether (`GIT_DIR`), with copies of the files that aren't in a folder of
 * their own. GoodVibes gives it these when it says that it starts, and puts them back when it has ended (`git-files.ts`).
 * What it starts itself is told the real folder again (`outsideScript`). What it has to make or delete directly in the top
 * folder of the repository, GoodVibes does for it (`git-landlock-steps.ts`).
 *
 * A Git that is called by its full path comes past all this. Where the text of the command names one, the shell gets a
 * function of that name. With Landlock alone any other goes back and starts this one, if it loads the library for that
 * (`beside-closed.c`). Otherwise GoodVibes saves afterwards what it could not (see `git-reports.ts`). So that a new branch
 * isn't an error for it, which would leave it halfway, it is told not to have a branch follow another one on its own in these
 * repositories.
 */
export interface GitCommand {
  /** Comes first on `PATH`, apart from what `first` names before it. */
  readonly folder: string;
  readonly first?: string | undefined;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  /** Where the second folders of submodules come while the command runs, and the names of those that are there already. */
  readonly later?: { readonly dir: string; readonly names: readonly string[] } | undefined;
  /** For every Git of the command. The one with the settings is always set, the others only where the command has none of its own. */
  readonly env: Readonly<Record<string, string>>;
  /** Where every Git says that it starts, if it does that at a socket. */
  readonly socket?: string | undefined;
  /** With Landlock alone it has to know what the command may change, and which library helps its programs with that (`landlock-sibling-access.ts`). */
  readonly setRights?: ((rights: LandlockRights, beside: string | null) => void) | undefined;
  /** What it has pushed. All of it is there once the command has ended. */
  readonly pushes: readonly GitPush[];
  /** By settings file, how many errors came from Gits that could not write it themselves and whose settings are saved. */
  readonly savedErrors?: ReadonlyMap<string, number> | undefined;
}

/** Whether this shell is `dash` or the one of BusyBox, as `sh` is on Debian, Ubuntu and Alpine. */
function isSmallShell(shell: string): boolean {
  const path = Bun.which(shell);
  try {
    return path !== null && /^(?:dash|ash|busybox)\b/.test(basename(realpathSync(path)));
  } catch {
    return false;
  }
}

/** The text of a command for a shell, with a function for each Git that it names by its full path. */
export function withNamedGits(argv: readonly string[], { folder }: Pick<GitCommand, 'folder'>): readonly string[] {
  const [shell = '', option = '', text = '', ...more] = argv;
  if (!/^(?:.*\/)?(?:ba)?sh$/.test(shell) || !/^-\w*c$/.test(option)) return argv;
  const named = [...new Set(text.match(/(?<![\w.~$}/-])(?:\/[\w.+-]+)+\/git(?![\w./-])/g) ?? [])].filter((path) => path !== join(lastingGitFolder(), 'git') && isProgram(path));
  if (named.length === 0) return argv;
  // These have no functions with such names, but aliases, from the next line on.
  if (isSmallShell(shell)) {
    const aliases = named.map((path) => `alias ${path}=${quoted(`GV_GIT=${path} ${quoted(join(folder, 'git'))}`)}`);
    return [shell, option, `${aliases.join('; ')}\n${text}`, ...more];
  }
  // Only Bash can name one like that, and not while it follows the standard. On macOS it is what `sh` is. A newer one doesn't look
  // for such names as long as it does. It goes on without then, but with what the standard changes in what commands do.
  const functions = quoted(named.map((path) => `function ${path} { GV_GIT=${path} ${quoted(join(folder, 'git'))} "$@"; }`).join('; '));
  const start = `case \${BASH_VERSION+:$SHELLOPTS:} in '') ;; *:posix:*) set +o posix; eval 'function /gv { :; }; '${functions}; set -o posix; /gv 2>/dev/null || { set +o posix; shopt -s inherit_errexit expand_aliases shift_verbose; } ;; *) eval ${functions} ;; esac; `;
  return [shell, option, start + text, ...more];
}

/** Where the `git` lies, beside the folders. */
export const GIT_COMMAND_FOLDER = 'bin';
/** Beside the `git`: the settings of the person, for a Git that is not called through it. */
const SETTINGS = 'settings';
/** Beside it as well: lines for a shell that a Git with a second folder has started. What runs there is not to know about it. */
const OUTSIDE = 'outside';

/** What Git may make anew in the folder, or put something else in the place of. It follows a link for that. */
const MAY_COME = ['packed-refs', 'shallow'];

/**
 * In a second folder: what stands for the folders of linked worktrees, and for the one above them. Git has to be told such a
 * folder, because it doesn't go by GIT_COMMON_DIR when it looks for the packed branches.
 */
const LINKED = '.linked';
/** Beside a second folder, after its name: what GoodVibes notes about the files of linked worktrees. */
const TREES = '.trees';
/** The same: the names of the folders that were missing in the real one, for the next start if GoodVibes ends before the command. */
const MADE_IN_REAL = '.made';
/** In the folder of a linked worktree: where it belongs. */
const CLOSED_IN_LINKED: ReadonlySet<string> = new Set(['commondir', 'gitdir', 'locked']);

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The same for a settings file of Git. */
const settingText = (text: string): string => `"${text.replace(/[\\"]/g, '\\$&').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`;

const lstatOrNull = (path: string) => lstatSync(path, { throwIfNoEntry: false }) ?? null;

const isProgram = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** A setting that a Git is told with its call. */
type Told = readonly [key: string, value: string];

/**
 * Git looks through the whole history before it cleans a repository, but not where a link leads. One that works in the second
 * folder altogether would delete the commits that only the history still names. So it doesn't clean by itself, for example
 * after a commit.
 */
const NO_CLEANING: readonly Told[] = [['gc.auto', '0'], ['maintenance.auto', 'false']];

/** The files that settings include by a path that starts where they are. A Git with the copy would look for them beside that. */
function includedBeside({ copy, file }: GitSettingsCopy): readonly Told[] {
  if (!/^[^#;\n]*\bpath\s*=/im.test(readFileSync(copy, 'latin1'))) return [];
  const listed = askGit('config', '--file', copy, '--no-includes', '-z', '--get-regexp', '^include(if\\..*)?\\.path$') ?? '';
  return listed.split('\0').flatMap((entry) => {
    const cut = entry.indexOf('\n');
    const [key, value, folder] = [entry.slice(0, cut), entry.slice(cut + 1), dirname(file)];
    if (cut < 0 || /^(?:$|\/|~|%\()/.test(value)) return [];
    // The same goes for the folder in a condition.
    return [[key.replace(/^(includeif\.gitdir(?:\/i)?:)\.(?=\/)/i, (_, start: string) => start + folder), resolve(folder, value)] as const];
  });
}

/** The second folder of one repository. */
export class GitFolderCopy {
  readonly folder: string;
  /** The hooks lie beside it, where the command can't write. */
  readonly hooks: string;
  /** What every Git that uses it is told, because it would not find it there. */
  private readonly told: Told[] = [];
  /** Where the repository itself says that its hooks are. Then they aren't called by way of its folder, so Git is told where they are. */
  private hooksPath: string | null = null;
  /** Whether everything that Git has made in it is in the real folder. */
  isSaved = false;
  /** Folders in the real one that were missing before. */
  private readonly made: string[] = [];
  /** The files in it, where the command can't make any in the real folder. */
  files: GitFiles | undefined;
  /** The same for each linked worktree that a Git of the command has worked in, by the name of its folder. */
  private readonly linked = new Map<string, GitFiles>();

  /**
   * `never`: names in the real folder that a command must not make or change. `top` is a folder of the repository's own files,
   * or empty for one that is left. Its hooks can lie there. `hooks`: where to put them instead.
   */
  constructor(readonly settings: GitSettingsCopy, readonly real: string, private readonly never: readonly string[], readonly top = '', hooks?: string | undefined) {
    this.folder = settings.folder;
    this.hooks = hooks ?? `${this.folder}.hooks`;
  }

  /** `isAlone`: nothing can be made in the real folder itself, so what isn't a folder there is a copy here. */
  begin(isAlone: boolean): boolean {
    if (!this.settings.prepareForGit()) return false;
    writeFileSync(`${this.folder}.never`, this.never.join('\n'), { mode: 0o600 });
    const real = openFolder(this.real);
    let names: readonly string[];
    try {
      // A new worktree notes where its own folder is, so that has to be the real one from the start. A history that is only
      // here would not be found by a Git that doesn't use this folder.
      const missing = ['worktrees', ...(isAlone ? ['logs'] : [])].filter((name) => !real.has(name));
      if (missing.length > 0) writeFileSync(`${this.folder}${MADE_IN_REAL}`, missing.join('\n'), { mode: 0o600 });
      for (const name of missing) {
        real.folder(name, 'make').close();
        this.made.push(name);
      }
      names = real.names().filter((name) => name !== 'config' && name !== 'hooks' && !name.endsWith('.lock'));
    } finally {
      real.close();
    }
    if (isAlone) {
      this.files = GitFiles.make(this.places());
      this.files.linkOthers(['config', 'hooks']);
      this.told.push(...NO_CLEANING);
    } else {
      for (const name of new Set([...names, ...MAY_COME])) symlinkSync(join(this.real, name), join(this.folder, name));
    }
    this.told.push(...includedBeside(this.settings));
    symlinkSync(this.writeHooks() ? this.hooks : join(this.real, 'hooks'), join(this.folder, 'hooks'));
    return true;
  }

  private readonly isClosed = (name: string): boolean => ['config', 'hooks', ...this.never].some((closed) => isPathEqual(closed, name));

  private places(): GitPlaces {
    return { real: this.real, folder: this.folder, notes: this.folder, isClosed: this.isClosed };
  }

  /** For the folder of a linked worktree. */
  private placesOf(id: string, notes: string): GitPlaces {
    return {
      ...this.places(),
      insideReal: `worktrees/${id}`,
      insideFolder: `${LINKED}/worktrees/${id}`,
      notes,
      isClosed: (name) => CLOSED_IN_LINKED.has(name),
    };
  }

  private filesOf(id: string): GitFiles {
    const known = this.linked.get(id);
    if (known) return known;
    if (id === '' || id === '.' || id === '..' || id.includes('/')) throw new Error('that is no worktree');
    mkdirSync(`${this.folder}${TREES}`, { recursive: true, mode: 0o700 });
    const notes = join(`${this.folder}${TREES}`, String(this.linked.size));
    writeFileSync(`${notes}.of`, id, { mode: 0o600 });
    this.makeRoom(id, `${notes}.folder`);
    const files = GitFiles.make(this.placesOf(id, notes));
    this.linked.set(id, files);
    return files;
  }

  /**
   * When a Git has worked in another linked worktree before, a link to the real folder stands where the one for this worktree has to
   * be. Puts a folder that shows the same in its place, so that no Git that looks through them misses it for a moment.
   */
  private makeRoom(id: string, next: string): void {
    const trees = OpenedFolder.open(this.folder, `${LINKED}/worktrees`, true);
    try {
      const own = join(trees.at, id);
      if (!lstatOrNull(own)?.isSymbolicLink()) return;
      const real = join(this.real, 'worktrees', id);
      const names = readdirSync(real).filter((name) => name !== 'commondir' && !/\.(?:lock|goodvibes)$/.test(name));
      mkdirSync(next, { mode: 0o700 });
      writeFileSync(join(next, 'commondir'), '../..\n', { mode: 0o600 });
      for (const name of names) symlinkSync(join(real, name), join(next, name));
      // Not every drive can have two change places.
      if (exchangePaths(next, own)) return unlinkSync(next);
      unlinkSync(own);
      renameSync(next, own);
    } finally {
      trees.close();
    }
  }

  /** Whether a Git that was told this uses the folder. */
  isFor(gitDir: string | undefined, commonDir: string | undefined): boolean {
    return gitDir === this.folder || commonDir === this.folder || (gitDir !== undefined && dirname(gitDir) === join(this.folder, LINKED, 'worktrees'));
  }

  /**
   * For a Git that starts, before it goes on: gives it the files. `gitDir` and `commonDir` are what it was told. False if it
   * has to wait. Undefined if it doesn't use this folder. `canPack`: it can change the list of packed branches in the real one.
   */
  letBegin(
    pid: number, gitDir: string | undefined, commonDir: string | undefined, use: (own: string) => GitUse, isLast: boolean, canPack: () => boolean,
  ): boolean | undefined {
    if (!this.files) return undefined;
    if (gitDir === this.folder) return this.files.begin(pid, use(this.real), isLast, canPack());
    if (commonDir === this.folder) return this.files.begin(pid, 'branches', isLast, canPack());
    const above = join(this.folder, LINKED, 'worktrees');
    if (gitDir === undefined || dirname(gitDir) !== above) return undefined;
    const id = basename(gitDir);
    const files = this.filesOf(id);
    if (!files.begin(pid, use(join(this.real, 'worktrees', id)), isLast)) return false;
    this.files.begin(pid, 'branches', true, canPack());
    this.showLinked(id, files);
    return true;
  }

  /** What Git looks for in the folder of a linked worktree and in the one above it, besides the files. */
  private showLinked(id: string, files: GitFiles): void {
    const [own, common, trees] = [
      OpenedFolder.open(this.folder, `${LINKED}/worktrees/${id}`), OpenedFolder.open(this.folder, LINKED), OpenedFolder.open(this.folder, `${LINKED}/worktrees`),
    ];
    try {
      const pointer = join(own.at, 'commondir');
      if (!lstatOrNull(pointer)) writeFileSync(pointer, '../..\n', { flag: 'wx', mode: 0o600 });
      files.linkOthers();
      for (const name of new Set([...readdirSync(this.folder), ...MAY_COME])) {
        if (name !== LINKED && name !== 'worktrees' && !name.endsWith('.lock')) common.link(join('..', name), name);
      }
      // Git looks through them for the branches that are checked out.
      for (const name of readdirSync(join(this.real, 'worktrees'))) trees.link(join(this.real, 'worktrees', name), name);
    } finally {
      for (const folder of [own, common, trees]) folder.close();
    }
  }

  /** Once a Git has ended. */
  end(pid: number): void {
    for (const files of this.linked.values()) files.end(pid);
    if (this.files?.end(pid)) this.settings.look();
  }

  /** The lines of the `git` for this one. `steps` are those of `GitSteps`. */
  toShell(settings: string, steps: string): string {
    return `if [ "$gv_common" -ef ${quoted(this.real)} ]; then
  gv_copy=${quoted(this.folder)}
  gv_settings=${quoted(settings)}
  gv_to_place=${quoted(this.toPlace())}
${steps}${this.files ? `  gv_files=${quoted(folderOfGitFolder(this.real) ?? '')}
  gv_bare=${/^(?:true|yes|on|1)$/i.test(coreSetting(this.real, 'bare') ?? '') ? '1' : ''}
  gv_is_change "$@" || {
    export GIT_TRACE2_PARENT_NAME=${BY_NAME_AS_IT_IS}
    ${AS_CALLED}
  }
` : ''}${this.told.map(([key, value]) => `  gv_tell ${quoted(key)} ${quoted(value)}\n`).join('')}${this.hooksPath === null ? '' : `  # Not where the command or another worktree says that they are elsewhere.
  ! gv_says ${[this.real, join(this.real, 'config'), this.hooksPath, hasSeparateSettings(this.real) ? '1' : ''].map(quoted).join(' ')} || gv_tell core.hooksPath ${quoted(this.hooks)}
`}fi`;
  }

  /** For `sed`: Git takes the folder it works in for the place of the main worktree, and this names the real one (see `SAY_PLACE`). */
  private toPlace(): string {
    const place = inPlace(basename(this.real) === '.git' ? dirname(this.real) : this.real);
    const folder = inPattern(existsSync(this.folder) ? realpathSync(this.folder) : this.folder);
    return `s/${folder}\\/${inPattern(LINKED)}/${place}/g;s/${folder}\\([^0-9/]\\)/${place}\\1/g`;
  }

  /** Calls the repository's own hook as Git would without us. */
  private hookScript(hook: string): string {
    const own = join(dirname(this.folder), GIT_COMMAND_FOLDER);
    return `#!/bin/sh
${this.files ? `. ${quoted(join(own, OUTSIDE))}\n` : `${putFirst(own)}unset GIT_COMMON_DIR GIT_TRACE2_PARENT_NAME\n${TAKE_BACK}`}${FORGET_COPY}[ -x ${quoted(hook)} ] || exit 0
exec ${quoted(hook)} "$@"
`;
  }

  private writeHooks(): boolean {
    const elsewhere = hooksPathOf(this.real, this.top);
    const from = elsewhere ? elsewhere.replace(/^~(?=\/)/, process.env['HOME'] ?? '~') : join(this.real, 'hooks');
    let names: string[] = [];
    try {
      names = readdirSync(resolve(this.top, from)).filter((name) => !name.endsWith('.sample') && isProgram(resolve(this.top, from, name)));
    } catch {
      // There are none.
    }
    if (names.length === 0) return false;
    this.hooksPath = elsewhere;
    mkdirSync(this.hooks, { mode: 0o700 });
    for (const name of names) {
      // Git runs a hook in the top folder of the worktree, whichever that is.
      const hook = join(isAbsolute(from) ? from : `./${from}`, name);
      writeFileSync(join(this.hooks, name), this.hookScript(isAbsolute(from) ? hook : `./${hook}`), { mode: 0o700 });
    }
    return true;
  }

  /** Before `finish` (see `git-files.ts`). */
  *waitForLocks(): Steps<void> {
    for (const files of [...this.linked.values(), this.files]) if (files) yield* files.waitForLocks();
  }

  /**
   * Once the command has ended: moves what Git has made beside the links to the real folder. Each thing goes as it is, with
   * one step, so that something the command has left running can't make it go anywhere else. What it has set is saved by
   * `settings`.
   */
  finish(): readonly string[] {
    const notes: string[] = [];
    openForOwner(this.folder, OWNER);
    this.isSaved = true;
    const all: (readonly [files: GitFiles, inside: string])[] = [...this.linked].map(([id, files]) => [files, `worktrees/${id}`]);
    if (this.files) all.push([this.files, '']);
    const isLate = new Set<string>();
    for (const [files, inside] of all) {
      const { notes: more, late } = files.finish();
      notes.push(...more);
      if (late.size > 0) isLate.add(inside);
      for (const [name, err] of late) {
        this.isSaved = false;
        notes.push(`${join(this.real, inside, name)} could not be saved (${err instanceof Error ? err.message : String(err)}). It is kept in ${this.folder}, and saved at the next start of GoodVibes.`);
      }
    }
    const names = readdirSync(this.folder);
    // The history is complete now, so the list of where it was cut off is gone.
    const isComplete = !this.files && names.includes('packed-refs') && !names.includes('shallow') && lstatOrNull(join(this.real, 'shallow'))?.isFile() === true;
    notes.push(...this.moveMade('', '', LINKED, this.isClosed, isLate.has('')));
    if (this.linked.size > 0) notes.push(...this.moveMade(LINKED, '', 'worktrees', this.isClosed, false));
    for (const id of this.linked.keys()) {
      const inside = `worktrees/${id}`;
      notes.push(...this.moveMade(`${LINKED}/${inside}`, inside, 'commondir', (name) => CLOSED_IN_LINKED.has(name), isLate.has(inside)));
    }
    if (isComplete || this.made.length > 0) notes.push(...this.tidyUp(isComplete ? ['shallow'] : []));
    return notes;
  }

  /** Deletes these files in the real folder, and the folders that were made in it for nothing. */
  private tidyUp(files: readonly string[]): readonly string[] {
    let real: HeldFolder | undefined;
    try {
      real = openFolder(this.real);
      for (const name of files) real.removeNow(name);
    } catch (err) {
      return files.map((name) => `${join(this.real, name)} could not be deleted (${err instanceof Error ? err.message : String(err)}). Git has no more use for it.`);
    } finally {
      for (const name of this.made) {
        try {
          real?.removeEmpty(name);
        } catch {
          // There is something in it now.
        }
      }
      real?.close();
    }
    return [];
  }

  /**
   * Moves what stands beside the links in a folder of this one to one in the real folder. With a name taken twice, both are kept.
   * `own`: what GoodVibes itself has made there, besides the settings. `isLate`: some of it belongs to `GitFiles`, which could not
   * save everything, and what it did save is still here as well.
   */
  private moveMade(insideFrom: string, insideTo: string, own: string, isClosed: (name: string) => boolean, isLate: boolean): readonly string[] {
    const shown = join(this.real, insideTo);
    const notes: string[] = [];
    let from: HeldFolder | undefined;
    let to: HeldFolder | undefined;
    try {
      from = openFolder(join(this.folder, insideFrom));
      for (const name of from.names()) {
        const st = lstatOrNull(join(from.path, name));
        if (name === 'config' || name === own || name.endsWith('.lock') || !(st?.isFile() || st?.isDirectory())) continue;
        if (isClosed(name)) {
          notes.push(`${join(shown, name)} is protected and was not saved.`);
          continue;
        }
        try {
          const [source, target] = [from, to ??= openFolder(shown)];
          const moveAs = (as: string): Steps<boolean> => moveBetween(source, name, target, st, as);
          if (doAtOnce(moveAs(name)) || (isLate && target.has(name))) continue;
          notes.push(savedBeside(join(shown, name), doAtOnce(moveBeside(name, moveAs))));
        } catch (err) {
          this.isSaved = false;
          notes.push(`${join(shown, name)} could not be written (${err instanceof Error ? err.message : String(err)}). It is kept in ${this.folder}, and moved at the next start of GoodVibes.`);
        }
      }
    } catch (err) {
      this.isSaved = false;
      notes.push(`What a Git has made for ${shown} could not be saved (${err instanceof Error ? err.message : String(err)}). It is kept in ${this.folder}.`);
    } finally {
      from?.close();
      to?.close();
    }
    return notes;
  }

  /**
   * The ones of these copies that a command of a GoodVibes that is no longer running had. Undefined while one of its Gits
   * still works there.
   */
  static leftIn(dir: string, copies: readonly GitSettingsCopy[]): readonly GitFolderCopy[] | undefined {
    const all = copies.flatMap((copy) => {
      try {
        const left = new GitFolderCopy(copy, dirname(copy.file), readFileSync(`${copy.folder}.never`, 'utf8').split('\n'));
        left.files = GitFiles.leftIn(left.places());
        const made = `${left.folder}${MADE_IN_REAL}`;
        if (existsSync(made)) left.made.push(...readFileSync(made, 'utf8').split('\n'));
        const trees = `${left.folder}${TREES}`;
        for (const name of existsSync(trees) ? readdirSync(trees) : []) {
          if (!name.endsWith('.of')) continue;
          const id = readFileSync(join(trees, name), 'utf8');
          try {
            const files = GitFiles.leftIn(left.placesOf(id, join(trees, name.slice(0, -'.of'.length))));
            if (files) left.linked.set(id, files);
          } catch {
            // The worktree is gone.
          }
        }
        return [left];
      } catch {
        // It was shown the settings alone.
        return [];
      }
    });
    const files = all.flatMap((left) => [...(left.files ? [left.files] : []), ...left.linked.values()]);
    if (files.length > 0 && isGitAtWork(dir)) {
      for (const each of files) each.leave();
      return undefined;
    }
    for (const each of files) each.takeOver();
    return all;
  }
}

/** These read what belongs to a branch, or its history, and change nothing. */
const ONLY_READ_BRANCHES = 'status | log | show | diff | cherry | rev-list | for-each-ref | rev-parse';
/** Commands that read or save what belongs to a branch. */
const ABOUT_BRANCHES = 'push | fetch | pull | branch | switch | checkout | status | log | show | diff | merge | cherry | rev-list | for-each-ref';

/**
 * To these, a commit can be named as `@{upstream}` or `@{push}`, and Git looks up which one that is. Besides hooks, they start no
 * program of the command, which would find the second folder in its variables.
 */
const TAKE_COMMITS = 'reset | restore | commit | merge-base | merge-tree | cherry-pick | revert | format-patch | tag | describe | shortlog | range-diff | show-branch | ls-tree '
  + '| read-tree | commit-tree | verify-commit | diff-tree | diff-index | cat-file | blame | annotate | grep | archive | name-rev | update-ref | bundle | notes | whatchanged '
  + '| reflog | fast-export | verify-tag | request-pull';
const NAMES_UPSTREAM = "*'@{'[uUpP]*";

/** Runs the real one as it was called. With Landlock alone it may have to be started by the library of `git-landlock-steps.ts`. */
const AS_CALLED = `exec \${${BY_VARIABLE}:+"$${BY_VARIABLE}"} "$gv_git" "$@"`;

/**
 * With a second folder, Git names that one as the place of the main worktree. So what lists where branches are checked out runs as it
 * was called, and so does what wants to check out the branch of the main worktree (`refusedTwice`): Git says where it is then.
 */
const NAMES_PLACES = "*' -vv '* | *' -avv '* | *' -vva '* | *' -v -v '* | *worktreepath*";

/** Which commands use the second folder. The others run as they were called. */
const USES = `case $gv_name in
  branch | for-each-ref) case " $* " in ${NAMES_PLACES}) ${AS_CALLED} ;; esac ;;
  ${ABOUT_BRANCHES}) ;;
  ${TAKE_COMMITS}) case "$*" in ${NAMES_UPSTREAM}) ;; *) ${AS_CALLED} ;; esac ;;
  bisect) case " $* " in *' bisect run '*) ${AS_CALLED} ;; ${NAMES_UPSTREAM}) ;; *) ${AS_CALLED} ;; esac ;;
  rev-parse) case " $* " in *' --git-common-dir '* | *' --git-path'*) ${AS_CALLED} ;; esac ;;
  config)
    # A list says what is set for a branch as well.
    case " $* " in
      *branch.*) ;;
      *alias.* | *' --show-origin '*) ${AS_CALLED} ;;
      *' --list '* | *' config list '* | *' config -l '* | *' --get-regexp '* | *' --regexp '*) ;;
      *) ${AS_CALLED} ;;
    esac
    ;;
  worktree) case " $* " in *' add '*) ;; *) ${AS_CALLED} ;; esac ;;
  rebase)
    case " $* " in
      *' -x'* | *' --exec'* | *' --continue '* | *' --skip '* | *' --abort '* | *' --quit '* | *' --edit-todo '*) ${AS_CALLED} ;;
      ${NAMES_UPSTREAM}) ;;
      *)
        # With nothing but options, it takes the remote branch.
        gv_own=$(($# - gv_left))
        gv_of=
        for gv_arg do
          gv_own=$((gv_own - 1))
          case $gv_own:$gv_of$gv_arg in
            -*:'- '*) gv_of= ;;
            -*:--onto | -*:--strategy | -*:--strategy-option | -*:--whitespace | -*:--empty | -*:--trailer) gv_of='- ' ;;
            -*:-*)
              # Letters can be joined. What is left here begins with the first one that can take something.
              case \${gv_arg#"\${gv_arg%%[!fikmnqv-]*}"} in
                [sXC]) gv_of='- ' ;;
                x*) ${AS_CALLED} ;;
              esac
              ;;
            -*) ${AS_CALLED} ;;
          esac
        done
        ;;
    esac
    ;;
  *) ${AS_CALLED} ;;
esac`;

/** What one of these has set for a branch is saved before the next Git goes on. So GoodVibes has to know that it has ended, unless it only reads. */
const MAY_SET = `    case $gv_name in
      branch)
        # Without an option that lists branches, it makes the one that is named, also with -v.
        gv_own=$(($# - gv_left))
        gv_of=
        gv_lists=
        gv_names=
        for gv_arg do
          gv_own=$((gv_own - 1))
          case $gv_own:$gv_of$gv_arg in
            -*:'- '*) gv_of= ;;
            -*:--sort | -*:--format) gv_lists=1 gv_of='- ' ;;
            -*:--all | -*:--remotes | -*:--list | -*:--show-current | -*:--sort=* | -*:--format=*) gv_lists=1 ;;
            -*:--contains* | -*:--no-contains* | -*:--merged* | -*:--no-merged* | -*:--points-at*) gv_lists=1 ;;
            -*:--verbose | -*:--quiet | -*:--color* | -*:--no-color | -*:--column* | -*:--no-column | -*:--abbrev* | -*:--no-abbrev | -*:--ignore-case) ;;
            # Letters can be joined, as in -vu.
            -*:--* | -*:-*[uUmMcCdDtf]*) gv_waits=1 ;;
            -*:-*[alr]*) gv_lists=1 ;;
            -*:-*) ;;
            -*) gv_names=1 ;;
          esac
        done
        [ -z "$gv_names" ] || [ -n "$gv_lists" ] || gv_waits=1
        # It reads what has been saved, not the copy.
        case " $* " in ${NAMES_PLACES}) gv_waits=1 ;; esac
        ;;
      for-each-ref) case "$*" in *worktreepath*) gv_waits=1 ;; esac ;;
      config)
        case " $* " in
          *' --get'* | *' config get '* | *' --list '* | *' -l '*) ;;
          *' branch.'*) gv_waits=1 ;;
        esac
        ;;
    esac`;

/**
 * A branch that is checked out in the main worktree can't be checked out, fetched or deleted in another one. Git says where it is
 * then. `asIs` has it look in the real folder, where it stops for the same reason. What it does with several branches at once goes on
 * in the second one, and `SAY_PLACE` corrects what it says.
 */
const refusedTwice = (asIs: string): string => `gv_places=
case $gv_name in
  checkout | switch | worktree | rebase | fetch | branch)
    gv_head=
    if [ ! "$gv_own" -ef "$gv_common" ] || [ "$gv_name" = worktree ]; then
      { IFS= read -r gv_head < "$gv_common/HEAD"; } 2>/dev/null
    fi
    case $gv_head in
      'ref: refs/heads/'?*)
        gv_head=\${gv_head#ref: refs/heads/}
        # Without the options of Git itself, of which -C and -c are something else.
        gv_said=" $* "
        gv_said=" \${gv_said#* $gv_name }"
        gv_before=
        case $gv_said in *" $gv_head ") gv_before="\${gv_said%"$gv_head "}" ;; esac
        case $gv_name:$gv_said in
          branch:*" $gv_head "*) gv_places=1 ;;
          fetch:*' -u '* | fetch:*' --update-head-ok '*) ;;
          fetch:*":$gv_head "* | fetch:*":refs/heads/$gv_head "*) ${asIs} ;;
        esac
        case $gv_name:$gv_before in
          *:) ;;
          worktree:*' -'[bBdf]* | worktree:*' --orphan'* | worktree:*' --detach'* | worktree:*' --force'*) ;;
          worktree:' add '*) ${asIs} ;;
          # Only with one that is to be checked out before.
          rebase:' -'* | rebase:' ' | rebase:' '*' '*' '*) ;;
          rebase:*) ${asIs} ;;
          # With any other word before or behind it, it isn't what is to be checked out.
          checkout:*' '[!-]* | switch:*' '[!-]* | checkout:*' -- '*) ;;
          *:*' -'[bcdtp]* | *:*' --create'* | *:*' --detach'* | *:*' --track'* | *:*' --orphan'* | *:*' --patch'* | *:*' --ignore-other'*) ;;
          checkout:* | switch:*) ${asIs} ;;
        esac
        ;;
    esac
    ;;
esac`;

/** For a path in a pattern of `sed`, and for one that takes the place of something. */
const inPattern = (path: string): string => path.replace(/[\\.*[\]^$/]/g, '\\$&');
const inPlace = (path: string): string => path.replace(/[\\&/]/g, '\\$&');

/** What `git branch` says is wrong with the branch of the main worktree names where that one is, and not the second folder. */
const SAY_PLACE = `if [ -n "$gv_places" ] && command -v sed >/dev/null 2>&1; then
  exec 4>&1 5>&2
  gv_code=$({ { ${AS_CALLED.slice('exec '.length)} 2>&1 >&4 3>&- 4>&- 5>&-; echo "$?" >&3; } | sed "$gv_to_place" >&5 3>&- 4>&-; } 3>&1)
  exit "$gv_code"
fi
`;

/** These change nothing in the folder of a repository, except for objects. */
const READS = [
  'status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'for-each-ref', 'ls-files', 'ls-tree', 'cat-file', 'describe', 'blame', 'annotate', 'grep', 'show-ref',
  'merge-base', 'name-rev', 'check-ignore', 'check-attr', 'check-ref-format', 'diff-tree', 'diff-files', 'diff-index', 'hash-object', 'shortlog', 'var', 'version', 'cherry',
  'count-objects', 'fsck', 'archive', 'whatchanged', 'format-patch', 'range-diff', 'ls-remote', 'verify-commit', 'verify-tag', 'verify-pack', 'commit-tree', 'merge-tree',
  'mktree', 'mktag', 'clean', 'show-branch', 'patch-id', 'interpret-trailers', 'stripspace', 'fast-export', 'credential', 'difftool', 'request-pull',
];
/** These change nothing that is checked out. */
const CHANGES_BRANCHES = new Set([
  ...READS, 'branch', 'tag', 'fetch', 'push', 'pull', 'remote', 'gc', 'maintenance', 'repack', 'pack-refs', 'prune', 'notes', 'replace', 'config', 'worktree',
]);

/** With bubblewrap, where everything the command needs has to be mounted before it starts. */
export interface GitInMounts {
  /** What names the settings of the person to the command, and the file of these as GoodVibes finds it. */
  readonly variable: 'GIT_CONFIG_GLOBAL' | 'GIT_CONFIG_SYSTEM';
  readonly settings: string | null;
  /** Where the command finds the socket at which every Git says that it starts. */
  readonly socket: string;
}

/** These change something that is checked out, or are used by others for that. */
const CHANGES_ALL = [
  'add', 'am', 'apply', 'bisect', 'checkout', 'checkout-index', 'cherry-pick', 'clone', 'commit', 'fast-import', 'help', 'init', 'merge', 'mergetool', 'mv', 'read-tree',
  'rebase', 'reflog', 'rerere', 'reset', 'restore', 'revert', 'rm', 'sparse-checkout', 'stash', 'submodule', 'switch', 'symbolic-ref', 'update-index', 'update-ref', 'write-tree',
];

/**
 * Where nothing can be made in the real folder: which commands use the second folder to change something. What only reads is
 * right in the real one, and so is what goes through all of the history, see `NO_CLEANING`. What sets up a repository gets the
 * error of the real one instead of being lost.
 */
const USES_ALONE = `gv_shell=
case $gv_name in
  '' | ${[...CHANGES_BRANCHES, ...CHANGES_ALL].join(' | ')}) ;;
  *)
    # The person's own name for something.
    gv_alias=$(unset GIT_TRACE2 GIT_TRACE2_PERF GIT_TRACE2_EVENT; "$gv_git" -C "$gv_at" \${gv_dir:+"--git-dir=$gv_dir"} config --get "alias.$gv_name" 2>/dev/null)
    case $gv_alias in
      '!'*) gv_shell=\${gv_alias#?} ;;
      [a-z]*) gv_name=\${gv_alias%% *} ;;
    esac
    ;;
esac
case $gv_name in
  '' | init | clone | help | submodule) ${AS_CALLED} ;;
  gc | prune | repack | sparse-checkout) gv_how=real ;;
  ${READS.join(' | ')}) gv_how=reads ;;
  config) case "$*" in *branch.*) gv_how=common ;; *) gv_how=reads ;; esac ;;
  worktree) case " $* " in *' add '*) gv_how=common ;; *) gv_how=real ;; esac ;;
  remote) case " $* " in *' update '* | *' prune '*) ;; *) gv_how=reads ;; esac ;;
  stash) case " $* " in *' stash list '* | *' stash show '*) gv_how=reads ;; esac ;;
  branch) case " $* " in ${NAMES_PLACES}) gv_how=reads ;; esac ;;
  reflog) case " $* " in *' --all '*) gv_how=real ;; *' expire '* | *' delete '* | *' drop '*) ;; *) gv_how=reads ;; esac ;;
  maintenance) case " $* " in *' run '*) gv_how=real ;; *) ${AS_CALLED} ;; esac ;;
esac`;

/**
 * A hook of a Git that works in the second folder has to find what that one has done. What takes a worktree away or cleans the
 * repository is right in the real one.
 */
const IS_CHANGE = `gv_is_change() {
  [ "$gv_how" != real ] || return 1
  [ "$gv_how" != reads ] || { [ "\${GV_IN_COPY-}" = "$gv_copy" ] && [ -f "$gv_copy/HEAD" ]; }
}`;

/** With GIT_COMMON_DIR, Git no longer passes over a `.git` that has nothing but a HEAD. */
const NAME_COMMON = `  if [ -n "$gv_passed" ]; then
    [ -n "$gv_top" ] || ${AS_CALLED}
    export GIT_DIR="$gv_own" GIT_WORK_TREE="$gv_top"
  fi
  export GIT_COMMON_DIR="$gv_copy"`;

/** Has Git work in the second folder, or in the one in it that stands for the folder of a linked worktree. */
const runAlone = (outside: string): string => `# Loose branches would be gone from the real folder before the packed ones are there.
[ "$gv_name" != pack-refs ] || set -- "$@" --no-prune
gv_main=
if [ "$gv_how" = common ]; then
${NAME_COMMON}
elif [ -z "$gv_shell" ]; then
  gv_main=1
  if [ "$gv_own" -ef "$gv_common" ]; then
    gv_tree=\${gv_tree:-\${gv_files:-$gv_top}}
    [ -n "$gv_tree" ] || [ -n "$gv_bare" ] || ${AS_CALLED}
    export GIT_DIR="$gv_copy"
  else
    gv_tree=\${gv_tree:-$gv_top}
    gv_id=\${gv_own%/}
    gv_id=\${gv_id##*/}
    { [ -n "$gv_tree" ] && [ "$gv_common/worktrees/$gv_id" -ef "$gv_own" ]; } || ${AS_CALLED}
    export GIT_DIR="$gv_copy/${LINKED}/worktrees/$gv_id"
  fi
  [ -z "$gv_tree" ] || export GIT_WORK_TREE="$gv_tree"
  # Git names it to its hooks.
  case \${GIT_INDEX_FILE-} in
    '') ;;
    .git/index) unset GIT_INDEX_FILE ;;
    *) [ ! "$GIT_INDEX_FILE" -ef "$gv_own/index" ] || unset GIT_INDEX_FILE ;;
  esac
fi
# What Git starts for the person can go to another repository.
gv_outside=${quoted(`[ ! -f ${quoted(outside)} ] || . ${quoted(outside)}; `)}
gv_own=$(($# - gv_left - 1))
gv_before=
for gv_arg do
  shift
  gv_own=$((gv_own - 1))
  if [ "$gv_own" -ge 0 ]; then
    # The options before the name say where the real folder is.
    case $gv_before in
      --git-dir | --work-tree)
        gv_before=
        [ -z "$gv_main" ] || continue
        ;;
      ?*) gv_before= ;;
      *)
        case $gv_arg in
          -C | -c | --namespace | --config-env | --attr-source | --super-prefix) gv_before=$gv_arg ;;
          --git-dir | --work-tree)
            gv_before=$gv_arg
            [ -z "$gv_main" ] || continue
            ;;
          --git-dir=* | --work-tree=*) [ -z "$gv_main" ] || continue ;;
        esac
        ;;
    esac
  elif [ "$gv_own" -eq -1 ]; then
    [ -z "$gv_shell" ] || set -- "$@" -c "alias.$gv_arg=!$gv_outside$gv_shell"
  elif [ "$gv_name" = rebase ]; then
    case $gv_before:$gv_arg in
      exec:*)
        gv_arg=$gv_outside$gv_arg
        gv_before=
        ;;
      :-x | :--exec | :-[a-z]x) gv_before=exec ;;
      :-x*) gv_arg=-x$gv_outside\${gv_arg#-x} ;;
      :--exec=*) gv_arg=--exec=$gv_outside\${gv_arg#--exec=} ;;
    esac
  elif [ "$gv_name$gv_before" = bisect ] && [ "$gv_arg" = run ]; then
    gv_before=run
    set -- "$@" run sh -c '[ ! -f "$0" ] || . "$0"; exec "$@"' ${quoted(outside)}
    continue
  fi
  set -- "$@" "$gv_arg"
done`;

/** For what a Git that works in this second folder has started. */
const outsideOf = ({ folder, real }: GitFolderCopy): string => `  ${quoted(folder)})
    export GV_IN_COPY=${quoted(folder)}
    unset GIT_WORK_TREE
    [ "\${GIT_INDEX_FILE-}" != ${quoted(`${folder}/index`)} ] || GIT_INDEX_FILE=${quoted(basename(real) === '.git' ? '.git/index' : `${real}/index`)}
    ${basename(real) === '.git' ? 'unset GIT_DIR' : `GIT_DIR=${quoted(real)}`}
    ;;
  ${quoted(`${folder}/${LINKED}/worktrees/`)}*)
    export GV_IN_COPY=${quoted(folder)}
    unset GIT_WORK_TREE
    [ "\${GIT_INDEX_FILE-}" != "$GIT_DIR/index" ] || GIT_INDEX_FILE=${quoted(`${real}/worktrees/`)}\${GIT_DIR##*/}/index
    GIT_DIR=${quoted(`${real}/worktrees/`)}\${GIT_DIR##*/}
    ;;
`;

/** Beside the `git`: the lines about the second folder of a submodule that has got one while the command runs (see `git-lazy-folders.ts`). */
const LATER = 'later';
/** The same for what a Git that works there has started, by the number of the folder. */
const LATER_OUTSIDE = 'outside-';

/** For what a Git with a second folder has started: Git is as it would be without that. */
const outsideScript = (own: string, dir: string, copies: readonly GitFolderCopy[], later: LaterGitFolders | undefined): string => `case \${GIT_COMMON_DIR-} in
  ${quoted(`${dir}/git-`)}*)
    export GV_IN_COPY="$GIT_COMMON_DIR"
    unset GIT_COMMON_DIR
    ;;
esac
case \${GIT_DIR-} in
${copies.map(outsideOf).join('')}${later === undefined ? '' : `  ${quoted(`${dir}/git-`)}*)
    gv_number=\${GIT_DIR#${quoted(`${dir}/git-`)}}
    gv_number=\${gv_number%%/*}
    [ ! -f ${quoted(join(own, LATER_OUTSIDE))}"$gv_number" ] || . ${quoted(join(own, LATER_OUTSIDE))}"$gv_number"
    ;;
`}esac
${TAKE_BACK}unset GIT_TRACE2_PARENT_NAME ${STEPS_VARIABLE}
${putFirst(own)}`;

/** Whether the branch that is checked out has no commit yet. `own` is the folder of the worktree, `common` the one of the repository. */
function isUnborn(own: string, common: string): boolean {
  const branch = /^ref: (.+)$/m.exec(readFileAt(join(own, 'HEAD')).text.toString())?.[1];
  if (branch === undefined || existsSync(join(common, branch))) return false;
  const packed = join(common, 'packed-refs');
  return !(existsSync(packed) && readFileAt(packed).text.includes(` ${branch}\n`));
}

/** What a Git that was called like this changes there. */
function useOf({ name, args }: ReturnType<typeof calledAs>, own: string, common: string): GitUse {
  const isAll = name === 'branch'
    ? args.some((arg) => /^(?:-\w*m\w*|--move)$/i.test(arg))
    : name === 'pull' ? isUnborn(own, common) : !CHANGES_BRANCHES.has(name);
  return isAll ? 'all' : 'branches';
}

/**
 * Gives each Git that changes something the files for it, and puts them back once it has ended. One that would stop halfway
 * doesn't get them, and then it changes nothing.
 */
export function watchGits(copies: readonly GitFolderCopy[], steps: GitSteps): GitWatcher {
  return {
    begin: (pid, isLast) => {
      try {
        const read = (what: string): readonly string[] => readFileSync(`/proc/${pid}/${what}`, 'utf8').split('\0').slice(0, -1);
        const variables = read('environ');
        const valueOf = (name: string): string | undefined => variables.find((variable) => variable.startsWith(`${name}=`))?.slice(name.length + 1);
        const [gitDir, commonDir, called] = [valueOf('GIT_DIR'), valueOf('GIT_COMMON_DIR'), calledAs(read('cmdline'))];
        for (const copy of copies) {
          if (copy.isFor(gitDir, commonDir) && !steps.mayGoOn(pid, called.name, valueOf(STEPS_VARIABLE), copy.real)) return true;
          const mayGoOn = copy.letBegin(pid, gitDir, commonDir, (own) => useOf(called, own, copy.real), isLast, () => steps.canPack(pid, copy.real));
          if (mayGoOn !== undefined) return mayGoOn;
        }
      } catch {
        // It has ended.
      }
      return true;
    },
    end: (pid) => {
      for (const copy of copies) copy.end(pid);
    },
  };
}

const assigned = (vars: Readonly<Record<string, string>>): string => Object.entries(vars).map(([name, value]) => `${name}=${quoted(value)}`).join(' ');

/** For a submodule without a second folder: asks for one if this Git is about to change something. A Git that says that it starts waits until that is read. */
const askForLater = (own: string, dir: string, { projects }: LaterGitFolders, vars: Readonly<Record<string, string>>, isAlone: boolean): string => `if [ -z "$gv_copy" ] && gv_real=$(CDPATH= cd -P -- "$gv_common" 2>/dev/null && pwd -P && echo .); then
  gv_real=\${gv_real%??}
  case $gv_real in
    ${projects.map((project) => `${quoted(`${join(project, 'modules')}/`)}*`).join(' | ')})
      gv_lines=${quoted(join(own, LATER))}$gv_real/config
      [ -f "$gv_lines" ] || case ${isAlone ? '$gv_how' : '$gv_name'} in
        ${isAlone ? 'reads' : ONLY_READ_BRANCHES}) ;;
        *)
          { printf '%s\\0' "$gv_real" > ${quoted(join(dir, REPORTS, ASKS))}$$; } 2>/dev/null
          ${assigned(vars)} "$gv_git" version >/dev/null 2>&1
          ;;
      esac
      [ ! -f "$gv_lines" ] || . "$gv_lines"
      ;;
  esac
fi
`;

/**
 * The `git` that stands before the real one. It starts no other program, except for one more process where it has to know
 * the real path of the folder it is in. `person` are the settings of the person, which `named` names, and `settings` the ones for
 * each repository. `find` are the lines for a Git without the variables of the command, and `hooks` are for what it starts. With `steps`,
 * Landlock is alone. `later` are the submodules that get their second folder while the command runs, and `programs` are for the
 * Gits that work in them.
 */
function gitScript(
  own: string, dir: string, copies: readonly GitFolderCopy[], person: string, settings: readonly string[], vars: Readonly<Record<string, string>>, steps: GitSteps | null, find: string,
  hooks: HooksThatFindGit | undefined, later: LaterGitFolders | undefined, programs: { readonly folder: string; readonly isDeep: boolean } | null, named: GitInMounts['variable'],
): string {
  const isAlone = steps !== null;
  return `#!/bin/sh
# Git, for a command of GoodVibes: the settings of its repositories are protected, and which remote branch belongs to a
# branch is saved by way of a copy. Everything else about Git is as always.
${isAlone ? `# A Git without this starts this one again (see "starting.h").
export GV_STARTED=1
` : ''}${programs === null ? '' : calledByGit(own, dir, programs.folder)}case \${${named}-} in
  ${quoted(`${own}/`)}*) export ${named}=${quoted(person)} ;;
esac
${find}${isAlone ? `. ${quoted(join(own, OUTSIDE))}\n` : TAKE_BACK}gv_rest=$PATH:
gv_git=\${GV_GIT-}
unset GV_GIT
while [ -z "$gv_git" ] && [ -n "$gv_rest" ]; do
  gv_git=\${gv_rest%%:*}/git
  gv_rest=\${gv_rest#*:}
  [ "$gv_git" != ${quoted(join(own, 'git'))} ] && [ "$gv_git" != ${quoted(join(lastingGitFolder(), 'git'))} ] && [ -f "$gv_git" ] && [ -x "$gv_git" ] && break
  gv_git=
done
if [ -z "$gv_git" ]; then
  echo 'git: not found' >&2
  exit 127
fi
${FIND_COMMAND}${TELL}${hooks?.lines ?? ''}case \${GIT_COMMON_DIR-} in
  ${quoted(`${dir}/git-`)}*) unset GIT_COMMON_DIR ;;
  ?*) exec "$gv_git" "$@" ;;
esac
${programs === null ? '' : worksInSubmodules(own, programs.folder, programs.isDeep)}gv_how=
${BY_VARIABLE}=
${isAlone ? `${USES_ALONE}
case $gv_how in
  # Nothing has to be known about what only reads.
  reads)` : `case $gv_name in
  # These start no hook that could call another Git, so nothing has to be known about them.
  status | log | show | diff | rev-parse | rev-list | config | branch | for-each-ref | ls-files | ls-tree | cat-file | describe | remote | tag | add | blame | \\
  grep | show-ref | symbolic-ref | merge-base | name-rev | reflog | check-ignore | diff-index | diff-tree | diff-files | hash-object | shortlog | var | version)`}
    gv_waits=
${isAlone ? '' : `${MAY_SET}\n`}    # Unless they have to wait for what another one could not save.
    for gv_report in ${quoted(join(dir, REPORTS))}/*; do
      [ ! -e "$gv_report" ] || gv_waits=1
      break
    done
    if [ -z "$gv_waits" ]; then
${Object.entries(vars).map(([name, value]) => `      [ "\${${name}-}" != ${quoted(value)} ] || unset ${name}`).join('\n')}
    fi
    ;;
esac
${isAlone ? '' : `${USES}\n`}
gv_passed=
if [ -n "$gv_dir" ]; then
  gv_top=.
  case $gv_dir in
    /*) gv_own=$gv_dir ;;
    *) gv_own=$gv_at/$gv_dir ;;
  esac
  # A Git that works in the submodules calls others there like that.
  if [ -f "$gv_own" ]; then
    gv_file=$gv_own
    IFS= read -r gv_own < "$gv_file"
    gv_own=\${gv_own#gitdir: }
    case $gv_own in
      /*) ;;
      *) gv_own=\${gv_file%/*}/$gv_own ;;
    esac
  fi
else
  gv_top=$(CDPATH= cd -P -- "$gv_at" 2>/dev/null && pwd -P) || exec "$gv_git" "$@"
  while :; do
    gv_head=
    if [ -h "$gv_top/.git/HEAD" ]; then
      gv_head=refs/
    elif [ -f "$gv_top/.git/HEAD" ]; then
      { IFS= read -r gv_head < "$gv_top/.git/HEAD"; } 2>/dev/null
    fi
    # Git passes over a folder whose HEAD names no branch and no commit.
    case $gv_head in
      ref:*)
        gv_head=\${gv_head#ref:}
        gv_head=\${gv_head#"\${gv_head%%[![:space:]]*}"}
        ;;
      *[!0-9A-Fa-f]*) ;;
      *) [ \${#gv_head} -lt 40 ] || gv_head=refs/ ;;
    esac
    case $gv_head in
      refs/*)
        if [ -x "$gv_top/.git/objects" ] && [ -x "$gv_top/.git/refs" ]; then
          gv_own=$gv_top/.git
          break
        fi
        gv_passed=1
        ;;
    esac
    if [ -f "$gv_top/.git" ]; then
      IFS= read -r gv_own < "$gv_top/.git"
      gv_own=\${gv_own#gitdir: }
      case $gv_own in
        /*) ;;
        *) gv_own=$gv_top/$gv_own ;;
      esac
      break
    fi
    if [ -f "$gv_top/HEAD" ] && { [ -d "$gv_top/objects" ] || [ -f "$gv_top/commondir" ]; }; then
      gv_own=$gv_top
      gv_top=
      break
    fi
    case $gv_top in
      '' | /) exec "$gv_git" "$@" ;;
    esac
    gv_top=\${gv_top%/*}
  done
fi
gv_common=$gv_own
if [ -f "$gv_own/commondir" ]; then
  IFS= read -r gv_common < "$gv_own/commondir"
  case $gv_common in
    /*) ;;
    *) gv_common=$gv_own/$gv_common ;;
  esac
fi
${isAlone ? `${refusedTwice('gv_how=reads')}\n${IS_CHANGE}` : refusedTwice(AS_CALLED)}
gv_copy=
${copies.map((copy, i) => copy.toShell(settings[i] ?? person, steps?.toShell(copy.real) ?? '')).join('\n')}
${later === undefined ? '' : askForLater(own, dir, later, vars, isAlone)}[ -n "$gv_copy" ] || ${AS_CALLED}
export GIT_TRACE2_PARENT_NAME=${BY_NAME}
case \${GIT_CONFIG_GLOBAL-} in ${quoted(person)} | ${quoted(join(own, WITH_HOOKS))}) export GIT_CONFIG_GLOBAL="$gv_settings" ;; esac
${isAlone ? `# GoodVibes has to know about each one that changes something.
[ "$gv_how" = reads ] || export ${assigned(vars)}
${runAlone(join(own, OUTSIDE))}` : NAME_COMMON}
${SAY_PLACE}${AS_CALLED}
`;
}

/** The person's settings as they are in this repository. Git goes by where it works for some of the conditions in there. */
function settingsIn(real: string, gitSettings: string): string {
  const listed = askGitIn(real, 'config', '--file', gitSettings, '--includes', '-z', '--list') ?? '';
  return listed.split('\0').map((entry) => {
    const cut = entry.indexOf('\n');
    const key = cut < 0 ? entry : entry.slice(0, cut);
    // What they include is in the list as well.
    return /^include(?:if)?\./.test(key) ? '' : lineFor(key, cut < 0 ? null : entry.slice(cut + 1));
  }).join('');
}

/** Stands for `*` and the like in a condition of Git's settings, and for the quotes around it. */
const inCondition = (path: string): string => `"gitdir:${path.replace(/[*?[\\]/g, '\\$&').replace(/[\\"]/g, '\\$&')}`;

/**
 * Writes the `git` for these repositories into `dir`. `gitSettings` are the settings of the person for the command, and
 * `open` the person's own files that it can read. With `steps`, Landlock is alone.
 */
export function writeGitCommand(
  dir: string, copies: readonly GitFolderCopy[], { reports, gate: { env, writable, socket } }: { readonly reports: GitReports; readonly gate: Gate },
  gitSettings: string, open: ReadonlySet<string>, steps: GitSteps | null, later: LaterGitFolders | undefined, inMounts: GitInMounts | undefined,
): GitCommand {
  const named = inMounts?.variable ?? 'GIT_CONFIG_GLOBAL';
  const folder = join(dir, GIT_COMMAND_FOLDER);
  const isAlone = steps !== null;
  mkdirSync(folder, { mode: 0o700 });
  const hasConditions = isAlone && /^\s*\[includeIf/im.test(readFileSync(gitSettings, 'utf8'));
  /** The person's settings as they are for one of the repositories. */
  const settingsFor = ({ real }: GitFolderCopy, i: number): string => {
    if (!hasConditions) return gitSettings;
    const file = join(folder, `person-${i}`);
    writeFileSync(file, settingsIn(real, gitSettings), { mode: 0o600 });
    return file;
  };
  const settings = copies.map(settingsFor);
  if (isAlone) writeFileSync(join(folder, OUTSIDE), outsideScript(folder, dir, copies, later), { mode: 0o600 });
  if (later) {
    later.tell = (copy) => {
      const { index } = copy.settings;
      if (isAlone) writeFileSync(join(folder, `${LATER_OUTSIDE}${index}`), `case $GIT_DIR in\n${outsideOf(copy)}esac\n`, { mode: 0o600 });
      const lines = join(folder, LATER, copy.real, 'config');
      mkdirSync(dirname(lines), { recursive: true, mode: 0o700 });
      // Another Git may be about to read it.
      writeFileSync(`${lines}.next`, copy.toShell(settingsFor(copy, index), steps?.toShell(copy.real) ?? ''), { mode: 0o600 });
      renameSync(`${lines}.next`, lines);
    };
  }
  const find = findSettings(gitSettings, open);
  // With a second folder, all hooks have this `git` first already.
  const hooks = isAlone || find === '' ? undefined : hooksFindGit(folder, gitSettings, [...copies, ...withHooks(later?.submodules ?? []).map(({ path, top }) => ({ real: path, top }))]);
  for (const [path, content, mode = 0o600] of [...(hooks?.files ?? []), ...lfsThatFindsGit(folder)]) {
    mkdirSync(dirname(join(folder, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, path), content, { mode });
  }
  hooks?.date();
  const programs = later ? {
    folder: join(dir, PROGRAMS),
    isDeep: [inMounts ? inMounts.settings ?? [] : gitSettings, copies.map(({ real }) => join(real, 'config'))].flat().some((file) => existsSync(file) && /recurse|\[include/i.test(readFileSync(file, 'utf8'))),
  } : null;
  if (programs) {
    mkdirSync(programs.folder, { mode: 0o700 });
    for (const [name, text] of filesForSubmodules(folder, programs.folder)) writeFileSync(join(folder, name), text, { mode: 0o600 });
  }
  writeFileSync(join(folder, 'git'), gitScript(folder, dir, copies, gitSettings, settings, env, steps, find, hooks, later, programs, named), { mode: 0o700 });
  writeFileSync(join(folder, 'alone'), '[branch]\n\tautoSetupMerge = false\n', { mode: 0o600 });
  writeFileSync(join(folder, SETTINGS), [
    `[include]\n\tpath = ${settingText(gitSettings)}\n`,
    ...copies.flatMap(({ real }) => [`[includeIf ${inCondition(real)}"]\n\tpath = alone\n`, `[includeIf ${inCondition(real)}/"]\n\tpath = alone\n`]),
  ].join(''), { mode: 0o600 });
  return {
    folder,
    readable: [folder, ...copies.map(({ hooks }) => hooks).filter((hooks) => existsSync(hooks)), ...(steps?.library ? [steps.library] : [])],
    writable: [...copies.map((copy) => copy.folder), ...writable, ...(steps ? [steps.folder] : []), ...(programs ? [programs.folder] : [])],
    later: later && { dir, names: later.names },
    env: { ...env, [named]: join(folder, SETTINGS) },
    socket,
    setRights: steps ? (rights, beside) => steps.setRights(rights, beside) : undefined,
    pushes: reports.pushes,
    savedErrors: reports.savedErrors,
  };
}
