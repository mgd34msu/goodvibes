import { randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { detectBubblewrapPath, runBackendSyncProbe } from './backends.ts';
import { readTextFileNoFollowSync } from './fs-safety.ts';
import { pythonEnvironment, quote } from './git-filters.ts';
import { explainHookName } from './git-identity.ts';
import { isPathAtOrInside, listStandInRoots } from './paths.ts';
import { isProcessRunning, processName } from './process-start.ts';
import { foldersOfPerson, removeOldSessionFolders, removeWithContents, sessionFolder } from './session-folder.ts';
import { runContained, unrefTimer } from './spawn.ts';
import { wrapContainedCommand, type WrappedCommand } from './wrap.ts';

const homeFolder = (): string => process.env['HOME']?.trim() || homedir();

/** All hooks of a commit see the same `/tmp`. In the private folder of the commit it has this name. */
const FOR_ONE_COMMIT = 'commit';
/** In the private folder of a commit: which process Git is, and where the scripts are when they lie in the repository. */
const GIT_NOTE = 'git';
const FOLDER_NOTE = 'scripts';

/** The hooks Git runs around a commit, in its order. Every other hook of a repository stays off. */
export const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'] as const;
export type CommitHook = (typeof COMMIT_HOOKS)[number];

/** Git gives these the file with the message of the commit. */
const WITH_ARGUMENTS: ReadonlySet<CommitHook> = new Set(['prepare-commit-msg', 'commit-msg']);

/** One program that Git runs at a hook: the file with the name of the hook, or a command from the settings. */
export interface CommitHookProgram {
  readonly at: CommitHook;
  /** `hook.<name>.command`, as the repository or the person has set it. */
  readonly setting?: { readonly name: string; readonly command: string } | undefined;
}

/** What a hook is called on screen. */
export const hookLabel = ({ at, setting }: CommitHookProgram): string =>
  setting ? `${setting.name.replace(/[\p{Cc}\p{Cf}]/gu, '?')} (${at})` : at;

export interface CommitHooks {
  /** The folder with the files. A relative one counts from the top of the worktree. */
  readonly folder: string;
  /** In the order in which Git runs them. */
  readonly programs: readonly CommitHookProgram[];
  /** These files are there, but Git skips them because they are not executable. */
  readonly skipped: readonly CommitHook[];
  /** What is wrong with the hooks in the settings. Git makes no commit then. */
  readonly fault?: string | undefined;
}

/** The hooks that `git commit` would run in this worktree. `gitFolder` is the one all worktrees of the repository share. */
export async function findCommitHooks(
  worktree: string,
  gitFolder: string,
  env: Readonly<Record<string, string>>,
): Promise<CommitHooks> {
  const readEnv: Record<string, string> = { ...env };
  // The settings of the computer are off otherwise, and can name the folder as well.
  if (!process.env['GIT_CONFIG_NOSYSTEM']) delete readEnv['GIT_CONFIG_NOSYSTEM'];
  const ask = (...args: string[]): ReturnType<typeof runContained> => runContained(['git', '--no-pager', ...args], {
    cwd: worktree, workspaceRoot: worktree, timeoutMs: 10_000, env: readEnv, replaceEnv: true, boundary: 'host-allowed',
  });
  const askSettings = async (...args: string[]): Promise<string[]> => {
    const res = await ask('config', '--null', ...args);
    if (res.exitCode > 1) throw new Error(`The hooks of this repository could not be found: ${res.stderr.trim()}`);
    return res.exitCode === 0 ? res.stdout.split('\0') : [];
  };

  let folder: string | undefined;
  const commands = new Map<string, string>();
  const isSet = new Set<string>();
  for (const entry of await askSettings('--get-regexp', '^(core\\.hookspath|hook\\..*)$')) {
    const [key = '', ...lines] = entry.split('\n');
    const [, name, what] = /^hook\.(.+)\.(command|event)$/.exec(key) ?? [];
    if (key === 'core.hookspath') folder ??= (await askSettings('--type=path', '--get', 'core.hooksPath'))[0];
    else if (name && what === 'command') commands.set(name, lines.join('\n'));
    else if (name) isSet.add(lines.join('\n'));
  }
  folder ??= join(gitFolder, 'hooks');

  let fault: string | undefined;
  /** Git itself says which ones run and in which order. Older versions, which don't know hooks in the settings, say nothing. */
  const named = async (at: CommitHook): Promise<CommitHookProgram[]> => {
    if (!isSet.has(at)) return [];
    const res = await ask('hook', 'list', '-z', at);
    if (res.exitCode === 128) fault ??= explainHookName(res.stderr, worktree).replace(/^fatal: /gm, '').trim();
    return (res.exitCode === 0 ? res.stdout.split('\0') : []).flatMap((name) => {
      const command = commands.get(name);
      if (command?.trim() === '') fault ??= `The setting hook.${name}.command is empty.`;
      return command === undefined ? [] : [{ at, setting: { name, command } }];
    });
  };

  const skipped: CommitHook[] = [];
  const programs = await Promise.all(COMMIT_HOOKS.map(async (at): Promise<CommitHookProgram[]> => {
    const inSettings = await named(at);
    // Set to nothing, `core.hooksPath` switches the files off.
    const file = folder && join(isAbsolute(folder) ? folder : join(worktree, folder), at);
    try {
      if (!file || !statSync(file).isFile()) return inSettings;
    } catch {
      return inSettings;
    }
    try {
      accessSync(file, constants.X_OK);
      return [...inSettings, { at }];
    } catch {
      skipped.push(at);
      return inSettings;
    }
  }));
  return { folder, programs: programs.flat(), skipped, ...(fault ? { fault } : {}) };
}

const PATHS_IN_COMMAND =
  /(?<=^|[\s;&|(=])(?:((?:~|\$HOME|\$\{HOME\})?\/[^\s"'\\$`|&;<>()*?[\]{}!#]+)|"((?:\$HOME|\$\{HOME\})?\/[^"\\$`]+)"|'(\/[^']+)')(?=$|[\s;&|)])/g;
/** Every command sees these as they are. */
const SYSTEM_PATH = /^\/(?:usr|bin|sbin|lib|lib64|opt|etc|nix\/store|dev|proc)(?:\/|$)/;

/**
 * A command from the settings as it can run in the sandbox, and what has to be shown for that: something outside of the
 * repository is there only if it is named, and only at its real place.
 */
function commandInSandbox(
  command: string,
  isShown: (path: string) => boolean,
): { readonly text: string; readonly outside: readonly string[] } {
  const home = homeFolder();
  const outside = new Set<string>();
  const text = command.replace(PATHS_IN_COMMAND, (word: string, bare?: string, inDouble?: string, inSingle?: string) => {
    const path = (bare ?? inDouble ?? inSingle ?? '').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
    if (SYSTEM_PATH.test(path)) return word;
    try {
      const real = realpathSync(path);
      if (isShown(real) && isShown(path)) return word;
      outside.add(real);
      if (isShown(path)) return word;
      let place = real;
      if (!statSync(real).isDirectory()) {
        // Beside a program there may be files that it needs. The home folder is never shown for that.
        const isTooMuch = (folder: string): boolean => isPathAtOrInside(realpathSync(home), folder);
        const folder = realpathSync(dirname(path));
        if (!isTooMuch(folder)) place = join(folder, basename(path));
        for (const file of new Set([place, real])) {
          const beside = pythonEnvironment(file) ?? dirname(file);
          if (!isTooMuch(beside)) outside.add(beside);
        }
      }
      return place === path ? word : quote(place);
    } catch {
      return word;
    }
  });
  return { text, outside: [...outside] };
}

/** What the safety flags and the environment of Git runs would otherwise hand down to the Git runs of a hook. */
const NOT_FOR_HOOKS = 'GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH GIT_ASKPASS GIT_PAGER LANGUAGE';

/** Of a longer output the end is shown, where a program says what went wrong. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface CommitHookInput {
  readonly hooks: CommitHooks;
  readonly worktree: string;
  /** The Git folder of this worktree, and the one it shares with the others. */
  readonly gitDir: string;
  readonly gitFolder: string;
  /** Git as a whole runs in the sandbox, and the hooks with it. */
  readonly contained: boolean;
  /** False when the person has switched the sandbox off. */
  readonly useSandbox: boolean;
}

export interface CommitHookEnd {
  readonly program: CommitHookProgram;
  readonly code: number;
  /** What it has printed. */
  readonly output: string;
}

/**
 * Lets Git run the hooks around one commit, each of them in the sandbox like a command of an agent. For that Git gets a
 * folder with a script for every hook, which runs the commands from the settings and then the file, as Git does.
 */
export class CommitHookRun {
  /** For Git, behind the safety flags. */
  readonly flags: readonly string[];
  /** What the sandbox has to show when Git as a whole runs in it. */
  readonly writable: readonly string[];
  readonly readable: readonly string[];
  /** What the hooks of this commit see as `/tmp`, as for a session. With it they see all that an agent's commands see. */
  readonly sessionFolder: string;
  private readonly programs: readonly CommitHookProgram[];
  private readonly folder: string;
  /** Closed to everything that runs in a sandbox. */
  private readonly ownFolder: string;
  private readonly releases: NonNullable<WrappedCommand['release']>[] = [];
  private readonly keepFor: NonNullable<WrappedCommand['keepFor']>[] = [];
  private pid: number | undefined;
  private isOver = false;

  static async prepare(input: CommitHookInput): Promise<CommitHookRun> {
    const root = privateFolders();
    // Under Landlock the hooks see the real `/tmp`: what the ones of an earlier commit have there goes first.
    if (!detectBubblewrapPath()) await Promise.all(removals.values());
    return new CommitHookRun(input, root);
  }

  private constructor(input: CommitHookInput, root: string) {
    const { hooks, worktree, gitDir, gitFolder, contained } = input;
    this.programs = hooks.programs;
    this.ownFolder = mkdtempSync(join(root, `${serviceName()}-`));
    inUse.add(this.ownFolder);
    this.folder = this.ownFolder;
    try {
      if (contained) {
        this.folder = join(gitDir, `gv-hooks-${randomUUID()}`);
        // Noted first, so that it doesn't stay when the service is killed.
        this.write(FOLDER_NOTE, this.folder, this.ownFolder);
        mkdirSync(this.folder, { mode: 0o700 });
      }
      const forNow = sessionFolder(FOR_ONE_COMMIT, this.ownFolder);
      if (!forNow) throw new Error('no folder could be made for their temporary files');
      this.sessionFolder = forNow;
      const inSight = [worktree, gitFolder, ...foldersOfPerson(realpathSync(homeFolder()))];
      const isShown = (path: string): boolean => inSight.some((folder) => isPathAtOrInside(path, folder));
      const shown = new Set<string>();
      const language = process.env['LANGUAGE'];
      const ownLanguage = language ? `export LANGUAGE=${quote(language)}\n` : '';
      for (const at of new Set(hooks.programs.map((program) => program.at))) {
        const steps = hooks.programs.flatMap((program, i) => (program.at === at ? [this.stepFor(program, i, input, isShown, shown)] : []));
        const script = join(this.folder, at);
        // As Git does it, all of them run, also when one has failed.
        writeFileSync(script, `#!/bin/sh\nunset ${NOT_FOR_HOOKS}\n${ownLanguage}failed=0\n${steps.join('')}exit "$failed"\n`, { mode: 0o700, flag: 'wx' });
        // Git leaves out what it can't start, and says nothing.
        accessSync(script, constants.X_OK);
      }
      this.flags = ['-c', `core.hooksPath=${this.folder}`];
      this.writable = [this.folder];
      this.readable = [...shown];
    } catch (err) {
      this.finish();
      throw new Error(`The hooks of this repository could not be prepared: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The part of a script that runs one program. The sandbox shows it what `isShown` says. What it has to show for this
   * program besides that is added to `shown`.
   */
  private stepFor(program: CommitHookProgram, i: number, input: CommitHookInput, isShown: (path: string) => boolean, shown: Set<string>): string {
    const { worktree, contained, useSandbox } = input;
    const inTemp = (temp: string): string => `export TMPDIR=${quote(temp)} TEMP=${quote(temp)} TMP=${quote(temp)}`;
    let argv: readonly string[];
    let inSandbox: string;
    let outside: readonly string[];
    if (program.setting) {
      const args = WITH_ARGUMENTS.has(program.at) ? ' "$@"' : '';
      const { text, outside: needed } = commandInSandbox(program.setting.command, isShown);
      const own = contained ? text : program.setting.command;
      argv = ['/bin/sh', '-c', `${own}${args}`, own];
      inSandbox = `${text}${args}`;
      outside = needed;
    } else {
      const folder = isAbsolute(input.hooks.folder) ? realpathSync(input.hooks.folder) : input.hooks.folder;
      const file = join(folder, program.at);
      const real = realpathSync(isAbsolute(file) ? file : join(worktree, file));
      argv = [isAbsolute(file) ? file : `./${file}`];
      inSandbox = 'exec "$0" "$@"';
      outside = [...(isAbsolute(folder) ? [folder] : []), real];
    }
    // What is in sight already would be read-only as a mount of its own.
    outside = outside.filter((path) => !isShown(path));
    for (const path of outside) shown.add(path);

    let command = argv.map(quote).join(' ');
    if (contained) {
      if (detectBubblewrapPath()) command = `${inTemp('/tmp')}\n${command}`;
    } else if (useSandbox) {
      const onDisk = join(this.sessionFolder, 'tmp');
      const temp = detectBubblewrapPath() ? '/tmp' : onDisk;
      const wrapped = wrapContainedCommand(['/bin/sh', '-c', `${inTemp(temp)}\n${inSandbox}`, argv.at(-1)!], {
        cwd: worktree,
        useBubblewrap: true,
        boundary: 'host-allowed',
        extraRoBinds: outside,
        privateTmpDir: onDisk,
        sessionFolder: this.sessionFolder,
      });
      if (wrapped.release) this.releases.push(wrapped.release);
      if (wrapped.keepFor) this.keepFor.push(wrapped.keepFor);
      if (wrapped.containmentStatus === 'active') {
        command = `${wrapped.sandboxBackend === 'landlock' ? 'BUN_BE_BUN=1 ' : ''}${wrapped.cmd.map(quote).join(' ')}`;
      }
    }
    const at = (entry: string): string => quote(join(this.folder, entry));
    // The hook writes into a file: a program it leaves running would keep a pipe open, and the commit waiting. `running`
    // is written before the look at `stop`, so that `stop()` either finds the hook or keeps it from starting.
    return `code=130
echo "$$ ${program.at} ${i}" > ${at('running')}
if [ ! -e ${at('stop')} ]; then
${command} "$@" > ${at(`${i}.out`)} 2>&1
code=$?
fi
[ ! -e ${at('stop')} ] || code=130
echo "$code" > ${at(`${i}.code`)}
rm -f ${at('running')}
[ ! -e ${at('stop')} ] || exit 130
[ "$code" = 0 ] || failed=$code
`;
  }

  /** To be told once Git runs. */
  begun(pid: number): void {
    this.pid = pid;
    this.write(GIT_NOTE, processName(pid) ?? '', this.ownFolder);
    for (const keepFor of this.keepFor) keepFor(pid);
  }

  /** Never through a link: what runs in the sandbox may be able to put one there. */
  private write(entry: string, text: string, folder = this.folder): void {
    try {
      writeFileSync(join(folder, entry), text, { flag: 'wx' });
    } catch {
      // It is there already.
    }
  }

  private note(entry: string): string | null {
    try {
      return readTextFileNoFollowSync(join(this.folder, entry), { maxBytes: 256 }).trim();
    } catch {
      return null;
    }
  }

  /** The hook that runs at the moment. */
  running(): CommitHookProgram | null {
    return this.programs[Number(this.note('running')?.split(' ')[2])] ?? null;
  }

  /** The hooks that ran, with their exit codes. */
  ended(): CommitHookEnd[] {
    return this.programs.flatMap((program, i) => {
      const code = this.note(`${i}.code`);
      return code ? [{ program, code: Number(code), output: this.output(i) }] : [];
    });
  }

  private output(i: number): string {
    let fd: number | undefined;
    try {
      fd = openSync(join(this.folder, `${i}.out`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const file = fstatSync(fd);
      if (!file.isFile()) return '';
      const from = Math.max(0, file.size - MAX_OUTPUT_BYTES);
      const bytes = Buffer.alloc(file.size - from);
      const raw = bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, from));
      // Without colours, and of a line that was written over and over only the last state.
      const text = Bun.stripANSI(raw).replace(/\r+\n/g, '\n').replace(/^.*\r/gm, '').trimEnd();
      return from > 0 ? `(The first ${Math.ceil(from / 1024)} KB are left out.)\n${text.slice(text.indexOf('\n') + 1)}` : text;
    } catch {
      return '';
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /**
   * Ends the hook the way Ctrl+C does, so that it can put back what it has moved aside, or at once with `force`. Git goes
   * on and finds that the hook has failed. No further hook starts.
   */
  stop(force: boolean): void {
    if (this.isOver) return;
    this.write('stop', '');
    if (this.pid === undefined) return;
    const all = listProcesses();
    const below = (some: readonly SeenProcess[]): SeenProcess[] => some.flatMap((one) => all.filter((other) => other.parent === one.pid));
    /** The nearest ones that fit, from the process the commit was started with on down. */
    const nearest = (fits: (one: SeenProcess) => boolean): SeenProcess[] => {
      let level = all.filter((one) => one.pid === this.pid);
      while (level.length > 0 && !level.some(fits)) level = below(level);
      return level.filter(fits);
    };
    const [script, name] = this.note('running')?.split(' ') ?? [];
    if (!name) {
      // No further hook starts. If Git itself takes its time, it can still be ended, and removes its locks then.
      if (force) signal(nearest((one) => one.name === 'git'), 'SIGTERM');
      return;
    }
    // In a sandbox the script knows itself by another number. The system names it after its file, cut to 15 letters.
    let level = nearest((one) => one.pid === Number(script) || one.name === name.slice(0, 15));
    const hook: SeenProcess[] = [];
    while (level.length > 0) {
      level = below(level);
      hook.push(...level);
    }
    // The sandbox itself would take everything in it along at once.
    const meant = force ? hook : hook.filter((one) => one.name !== 'bwrap');
    if (meant.length > 0) signal(meant, force ? 'SIGKILL' : 'SIGINT');
    // It is about to start, or has just ended.
    else unrefTimer(setTimeout(() => this.stop(force), 50));
  }

  /** Once Git has ended. */
  finish(): void {
    this.isOver = true;
    for (const note of this.releases.splice(0).flatMap((release) => release())) console.warn(`[goodvibes:sandbox] ${note}`);
    removePrivateFolder(this.ownFolder);
  }
}

interface SeenProcess {
  readonly pid: number;
  readonly parent: number;
  readonly name: string;
}

function listProcesses(): SeenProcess[] {
  if (process.platform === 'linux') {
    return readdirSync('/proc').filter((entry) => /^\d+$/.test(entry)).flatMap((entry) => {
      try {
        // `pid (name) state parent …`, and the name may hold parentheses itself.
        const stat = readFileSync(`/proc/${entry}/stat`, 'latin1');
        const end = stat.lastIndexOf(')');
        const [state, parent] = stat.slice(end + 2).split(' ');
        return state === 'Z' ? [] : [{ pid: Number(entry), parent: Number(parent), name: stat.slice(stat.indexOf('(') + 1, end) }];
      } catch {
        return [];
      }
    });
  }
  const res = runBackendSyncProbe(['/bin/ps', '-axo', 'pid=,ppid=,comm='], { stdout: 'pipe', stderr: 'ignore' });
  return new TextDecoder().decode(res.stdout).split('\n').flatMap((line) => {
    const parts = /^\s*(\d+)\s+(\d+)\s+(?:.*\/)?(.*)$/.exec(line);
    return parts ? [{ pid: Number(parts[1]), parent: Number(parts[2]), name: parts[3]! }] : [];
  });
}

function signal(processes: readonly SeenProcess[], name: NodeJS.Signals): void {
  for (const { pid } of processes) {
    try {
      process.kill(pid, name);
    } catch {
      // It has just ended.
    }
  }
}

let ownName: string | undefined;
const serviceName = (): string => (ownName ??= processName(process.pid) ?? `${process.pid}-0`);

/** The private folders of the commits that run now, and the ones that are being deleted. */
const inUse = new Set<string>();
const removals = new Map<string, Promise<void>>();

/**
 * Where every commit gets a private folder. It is covered in every sandbox: the scripts in there run outside, so nothing
 * may write to them. Folders that were left behind are deleted from here on.
 */
function privateFolders(): string {
  const place = listStandInRoots(homeFolder())[0];
  if (!place) throw new Error('the folder of GoodVibes was not found');
  const root = join(dirname(place), 'commit-hooks');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(root)) if (isAbandoned(root, entry)) removePrivateFolder(join(root, entry));
  return root;
}

const noteIn = (folder: string, name: string): string => {
  try {
    return readFileSync(join(folder, name), 'utf8');
  } catch {
    return '';
  }
};

/** Left behind by a service that was killed, once its commit has ended too, or by one that couldn't delete all of it. */
function isAbandoned(root: string, entry: string): boolean {
  const folder = join(root, entry);
  if (inUse.has(folder) || removals.has(folder)) return false;
  if (isProcessRunning(entry) && !entry.startsWith(`${serviceName()}-`)) return false;
  return !isProcessRunning(noteIn(folder, GIT_NOTE));
}

/** The commit that has ended doesn't wait for that. What can't be deleted now is tried again before a later one. */
function removePrivateFolder(folder: string): void {
  const remove = async (): Promise<void> => {
    const inGit = noteIn(folder, FOLDER_NOTE);
    if (inGit) await removeWithContents(inGit);
    // What the hooks have in the real `/tmp` is only known from the list in here.
    if (await removeOldSessionFolders(() => new Set(), folder)) await removeWithContents(folder);
  };
  inUse.delete(folder);
  removals.set(folder, remove().catch(() => {}).finally(() => removals.delete(folder)));
}
