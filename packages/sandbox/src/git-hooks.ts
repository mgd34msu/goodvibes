import {
  accessSync, closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { detectBubblewrapPath, runBackendSyncProbe } from './backends.ts';
import { readTextFileNoFollowSync } from './fs-safety.ts';
import { quote } from './git-filters.ts';
import { ensurePrivateSafeTmpCwd, isPathAtOrInside, listStandInRoots } from './paths.ts';
import { runContained, unrefTimer } from './spawn.ts';
import { wrapContainedCommand, type WrappedCommand } from './wrap.ts';

/** The hooks Git runs around a commit, in its order. Every other hook of a repository stays off. */
export const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'] as const;
export type CommitHook = (typeof COMMIT_HOOKS)[number];

export interface CommitHooks {
  /** Their folder. A relative one counts from the top of the worktree. */
  readonly folder: string;
  readonly names: readonly CommitHook[];
  /** These are there, but Git skips them because they are not executable. */
  readonly skipped: readonly CommitHook[];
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
  const res = await runContained(['git', '--no-pager', 'config', '--null', '--type=path', '--get', 'core.hooksPath'], {
    cwd: worktree, workspaceRoot: worktree, timeoutMs: 10_000, env: readEnv, replaceEnv: true, boundary: 'host-allowed',
  });
  if (res.exitCode > 1) throw new Error(`The hooks of this repository could not be found: ${res.stderr.trim()}`);
  const folder = res.exitCode === 0 ? res.stdout.split('\0')[0]! : join(gitFolder, 'hooks');
  const names: CommitHook[] = [];
  const skipped: CommitHook[] = [];
  // Set to nothing, it switches the hooks off.
  for (const name of folder ? COMMIT_HOOKS : []) {
    const file = join(isAbsolute(folder) ? folder : join(worktree, folder), name);
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    try {
      accessSync(file, constants.X_OK);
      names.push(name);
    } catch {
      skipped.push(name);
    }
  }
  return { folder, names, skipped };
}

/** What the safety flags and the environment of Git runs would otherwise hand down to the Git runs of a hook. */
const NOT_FOR_HOOKS = 'GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH GIT_ASKPASS GIT_PAGER';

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

/**
 * Lets Git run the hooks of a repository around one commit, each of them in the sandbox like a command of an agent. For
 * that Git gets a folder with a script for every hook that is there.
 */
export class CommitHookRun {
  /** For Git, behind the safety flags. */
  readonly flags: readonly string[];
  /** What the sandbox has to show when Git as a whole runs in it. */
  readonly writable: readonly string[];
  readonly readable: readonly string[];
  private readonly folder: string;
  private readonly releases: NonNullable<WrappedCommand['release']>[] = [];
  private pid: number | undefined;
  private isOver = false;

  constructor(input: CommitHookInput) {
    const { hooks, worktree, gitDir, gitFolder, contained } = input;
    this.folder = contained ? mkdtempSync(join(gitDir, 'gv-hooks-')) : makePrivateFolder();
    try {
      const shown = new Set<string>();
      const isShown = (path: string): boolean => isPathAtOrInside(path, worktree) || isPathAtOrInside(path, gitFolder);
      const folder = isAbsolute(hooks.folder) ? realpathSync(hooks.folder) : hooks.folder;
      for (const name of hooks.names) {
        const file = join(folder, name);
        const real = realpathSync(isAbsolute(file) ? file : join(worktree, file));
        const outside = [...(isAbsolute(folder) && !isShown(folder) ? [folder] : []), ...(isShown(real) ? [] : [real])];
        for (const path of outside) shown.add(path);
        const script = join(this.folder, name);
        writeFileSync(script, this.scriptFor(name, input, isAbsolute(file) ? file : `./${file}`, outside), { mode: 0o700, flag: 'wx' });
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

  private scriptFor(name: CommitHook, input: CommitHookInput, file: string, outside: readonly string[]): string {
    const inTemp = (temp: string): string => `export TMPDIR=${quote(temp)} TEMP=${quote(temp)} TMP=${quote(temp)}`;
    let command = quote(file);
    if (input.contained) {
      if (detectBubblewrapPath()) command = `${inTemp('/tmp')}\n${command}`;
    } else if (input.useSandbox) {
      const temp = detectBubblewrapPath() ? '/tmp' : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
      const wrapped = wrapContainedCommand(['/bin/sh', '-c', `${inTemp(temp)}; exec "$0" "$@"`, file], {
        cwd: input.worktree,
        useBubblewrap: true,
        boundary: 'host-allowed',
        extraRoBinds: outside,
        privateTmpDir: temp,
      });
      if (wrapped.release) this.releases.push(wrapped.release);
      if (wrapped.containmentStatus === 'active') {
        command = `${wrapped.sandboxBackend === 'landlock' ? 'BUN_BE_BUN=1 ' : ''}${wrapped.cmd.map(quote).join(' ')}`;
      }
    }
    const at = (entry: string): string => quote(join(this.folder, entry));
    // The hook writes into a file: a program it leaves running would keep a pipe open, and the commit waiting. `running`
    // is written before the look at `stop`, so that `stop()` either finds the hook or keeps it from starting.
    return `#!/bin/sh
unset ${NOT_FOR_HOOKS}
echo "$$ ${name}" > ${at('running')}
if [ ! -e ${at('stop')} ]; then
${command} "$@" > ${at(`${name}.out`)} 2>&1
code=$?
fi
[ ! -e ${at('stop')} ] || code=130
echo "$code" > ${at(`${name}.code`)}
rm -f ${at('running')}
exit "$code"
`;
  }

  /** To be told once Git runs. */
  begun(pid: number): void {
    this.pid = pid;
    this.write('git', String(pid));
  }

  /** Never through a link: what runs in the sandbox may be able to put one there. */
  private write(entry: string, text: string): void {
    try {
      writeFileSync(join(this.folder, entry), text, { flag: 'wx' });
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
  running(): CommitHook | null {
    const name = this.note('running')?.split(' ')[1];
    return COMMIT_HOOKS.find((hook) => hook === name) ?? null;
  }

  /** The hooks that ran, with their exit codes. */
  ended(): { readonly name: CommitHook; readonly code: number }[] {
    return COMMIT_HOOKS.flatMap((name) => {
      const code = this.note(`${name}.code`);
      return code ? [{ name, code: Number(code) }] : [];
    });
  }

  /** What a hook has printed. */
  output(name: CommitHook): string {
    let fd: number | undefined;
    try {
      fd = openSync(join(this.folder, `${name}.out`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
    rmSync(this.folder, { recursive: true, force: true });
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

/** A folder that is covered in every sandbox: the scripts in it run outside, so nothing in there may write to them. */
function makePrivateFolder(): string {
  const place = listStandInRoots(process.env['HOME']?.trim() || homedir())[0];
  if (!place) throw new Error('the folder of GoodVibes was not found');
  const root = join(dirname(place), 'commit-hooks');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  clearAbandoned(root);
  return mkdtempSync(join(root, `${process.pid}-`));
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Removes what a service that was killed has left behind, once its commit has ended too. */
function clearAbandoned(root: string): void {
  for (const entry of readdirSync(root)) {
    if (isRunning(Number.parseInt(entry, 10) || process.pid)) continue;
    let git = 0;
    try {
      git = Number(readFileSync(join(root, entry, 'git'), 'utf8'));
    } catch {
      // It never came to the commit.
    }
    if (!git || !isRunning(git)) rmSync(join(root, entry), { recursive: true, force: true });
  }
}
