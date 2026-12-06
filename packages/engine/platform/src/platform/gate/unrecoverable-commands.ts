/**
 * Shell commands that delete or overwrite something nothing on this machine
 * keeps a copy of, recognised by code from the parsed command, before and
 * regardless of any reading. No model.
 *
 * The exec tool records no undo for what a command does, so a command that
 * removes files, discards uncommitted work, rewrites shared history, wipes a
 * device or drops a database table is a deletion only the owner decides
 * (gate/classify.ts `unrecoverable-delete`). Each rule below names one program
 * and the arguments with which it destroys. The programs are found by the
 * gate's one command walk (command-walk.ts): through `sudo`, `env`, `xargs`,
 * `setsid`, `flock` and the other wrappers, into `sh -c` / `eval` strings,
 * `$(...)`, `find -exec`, the shell's grouping and keywords, and the shell
 * scripts a command runs. A command nested too deeply to read, a script too
 * large to read, and a script that cannot be read (missing when the call is
 * judged, read from a shell's standard input, relative to a directory code
 * cannot follow, a script path or a `-c` / `eval` program built when the
 * command runs) count as a deletion, so what code cannot see fails closed. What these rules do not
 * name stays a judgment, where a confident reading still puts it on the
 * owner's list.
 *
 * Cost per call: one parse of each command string the call carries (the same
 * parser the exec tool uses), only for calls that carry a command; per shell
 * script a command runs, one stat and one read of at most 256 KiB.
 */
import { consumesNextValueFlag, walkCommands } from './command-walk.js';
import type { ShellCommandAt } from '../runtime/permissions/exec-command-text.js';

/** What a call destroys, in words. */
export interface Destruction {
  readonly reason: string;
  /** Code could not read what the command runs (nested too deeply, a script too large or unreadable); held as a deletion so it fails closed. */
  readonly unread: boolean;
}

/** Programs whose every run removes or destroys what it names. */
const REMOVERS: ReadonlySet<string> = new Set(['rm', 'unlink', 'shred', 'srm', 'wipe', 'wipefs', 'mkswap', 'blkdiscard']);
/** Database clients whose statement text is read for a drop or truncate. */
const DATABASE_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'duckdb',
]);
const DATABASE_DESTRUCTION = /\b(?:drop\s+(?:table|database|schema|collection|index|view)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;

/** git's global options that take the next word as their value when written without `=`. */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
]);

/** What `git <subcommand> ...` destroys, or undefined. */
function gitDestroys(args: readonly string[]): string | undefined {
  // Global options before the subcommand, each with its value when it takes one.
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) index += GIT_VALUE_OPTIONS.has(args[index]!) ? 2 : 1;
  const sub = args[index];
  const rest = args.slice(index + 1);
  const dashDash = rest.indexOf('--');
  const optionArgs = dashDash >= 0 ? rest.slice(0, dashDash) : rest;
  const pathArgs = dashDash >= 0 ? rest.slice(dashDash + 1) : [];
  const has = (...flags: string[]) => optionArgs.some((word) => flags.includes(word));
  const shortFlag = (letter: string) => optionArgs.some((word) => /^-[A-Za-z]+$/.test(word) && word.includes(letter));
  switch (sub) {
    case 'clean': {
      let dryRun = false;
      for (let i = 0; i < optionArgs.length; i += 1) {
        const word = optionArgs[i]!;
        if (word === '-e' || word === '--exclude') {
          i += 1;
          continue;
        }
        if (word === '--no-dry-run') {
          dryRun = false;
          continue;
        }
        if (word === '-n' || word === '--dry-run') {
          dryRun = true;
          continue;
        }
        if (/^-[A-Za-z]+$/.test(word)) {
          const eAt = word.indexOf('e');
          const flagsPart = eAt >= 0 ? word.slice(1, eAt) : word.slice(1);
          if (flagsPart.includes('n')) dryRun = true;
          if (eAt === word.length - 1) i += 1;
        }
      }
      return dryRun ? undefined : 'git clean deletes untracked files, which git keeps no copy of';
    }
    case 'reset':
      return has('--hard', '--merge', '--keep') ? 'git reset --hard discards uncommitted changes' : undefined;
    case 'checkout':
      return dashDash >= 0 || optionArgs.includes('.') || pathArgs.includes('.') || has('-f', '--force') || shortFlag('f')
        ? 'git checkout over files discards their uncommitted changes' : undefined;
    case 'restore': {
      const restoreValueOpts = new Set([
        '-s', '--source', '--conflict', '-U', '--unified', '--inter-hunk-context', '--pathspec-from-file',
      ]);
      let staged = false;
      let worktree: boolean | undefined;
      for (let i = 0; i < optionArgs.length; i += 1) {
        const word = optionArgs[i]!;
        if (restoreValueOpts.has(word)) {
          i += 1;
          continue;
        }
        if (word === '--staged' || word === '-S') {
          staged = true;
          continue;
        }
        if (word === '--no-staged') {
          staged = false;
          continue;
        }
        if (word === '--worktree' || word === '-W') {
          worktree = true;
          continue;
        }
        if (word === '--no-worktree') {
          worktree = false;
          continue;
        }
        if (/^-[A-Za-z]+$/.test(word)) {
          for (let at = 1; at < word.length; at += 1) {
            const ch = word[at]!;
            if (ch === 'S') staged = true;
            else if (ch === 'W') worktree = true;
            else if (ch === 's' || ch === 'U') {
              if (at === word.length - 1) i += 1;
              break;
            }
          }
        }
      }
      const stagedOnly = staged && worktree !== true;
      return rest.length > 0 && !stagedOnly ? 'git restore discards uncommitted changes' : undefined;
    }
    case 'push':
      return has('--force', '-f', '--force-with-lease', '--mirror', '--delete', '-d', '--prune')
        || shortFlag('f')
        || shortFlag('d')
        || optionArgs.some((word) => word.startsWith('--force-with-lease='))
        || rest.some((word) => (word.startsWith('+') || word.startsWith(':')) && word.length > 1)
        ? 'a forced or deleting git push overwrites or removes history on the remote' : undefined;
    case 'branch':
      return shortFlag('D') || ((has('--delete') || shortFlag('d')) && (has('--force') || shortFlag('f')))
        ? 'git branch -D deletes a branch whether or not it was merged' : undefined;
    case 'stash':
      return optionArgs[0] === 'drop' || optionArgs[0] === 'clear' ? 'git stash drop or clear deletes stashed changes' : undefined;
    case 'worktree':
      return optionArgs[0] === 'remove' && (has('--force') || shortFlag('f'))
        ? 'git worktree remove --force deletes a worktree with its uncommitted changes' : undefined;
    default:
      return undefined;
  }
}

/** docker/podman global options that take the next argv token as their value when written without `=`. */
const CONTAINER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-c', '-H', '-l',
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--transient-store', '--url', '--volumepath',
]);

/** What `docker`/`podman` destroys (after skipping leading global options), or undefined. */
function containerDestroys(name: string, args: readonly string[]): string | undefined {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    const opt = args[index]!;
    if (opt === '--') {
      index += 1;
      break;
    }
    index += consumesNextValueFlag(opt, CONTAINER_GLOBAL_VALUE_OPTIONS) ? 2 : 1;
  }
  const sub = args[index];
  const action = args[index + 1];
  const rest = args.slice(index + 2);
  if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
    return `${name} volume ${action} deletes stored volume data`;
  }
  if (
    sub === 'system'
    && action === 'prune'
    && rest.some((word) => word === '--volumes' || (word.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(word)))
  ) {
    return `${name} system prune --volumes deletes stored volume data`;
  }
  return undefined;
}

/** What one program run with these arguments destroys, or undefined. Wrappers, shells, scripts and `find -exec` are read by the walk. */
function programDestroys(name: string, args: readonly string[]): string | undefined {
  if (REMOVERS.has(name)) return `${name} deletes what it names, and nothing keeps a copy`;
  if (name.startsWith('mkfs')) return `${name} formats a device, erasing it`;
  if (name === 'dd' && args.some((word) => word.startsWith('of='))) return 'dd writes over its output file or device';
  if (name === 'truncate') return 'truncate cuts a file\'s contents away';
  if (name === 'find' && args.some((word) => word === '-delete')) return 'find -delete deletes every file it matches';
  if (name === 'git') return gitDestroys(args);
  if (name === 'docker' || name === 'podman') return containerDestroys(name, args);
  if (DATABASE_CLIENTS.has(name) && args.some((word) => DATABASE_DESTRUCTION.test(word))) return `${name} drops or truncates stored data`;
  return undefined;
}

/**
 * The first destruction the commands carry (`git clean deletes untracked
 * files, which git keeps no copy of`); undefined when none of them is one
 * these rules recognise. `directory` is the call's working directory: a
 * command without a `cwd` of its own reads a relative script path from it.
 */
export function unrecoverableDeletionIn(commands: readonly ShellCommandAt[], directory: string | undefined): Destruction | undefined {
  return walkCommands<Destruction>(commands, (run) => {
    const reason = programDestroys(run.name, run.args);
    return reason === undefined ? undefined : { reason, unread: false };
  }, {
    directory,
    tooDeep: (name) => ({ reason: `${name} runs a command nested too deeply to read`, unread: true }),
    onScriptTooLarge: (path) => ({ reason: `it runs the script ${path}, which is too large to read`, unread: true }),
    onUnread: (what) => ({ reason: `it runs ${what}`, unread: true }),
    fromScript: (path, found) => found.unread ? found : { reason: `the script ${path} it runs: ${found.reason}`, unread: false },
  });
}

/** An exec file operation that deletes, or overwrites its destination, is a deletion too. */
export function fileOperationDestroys(args: Record<string, unknown>): string | undefined {
  const ops = args['file_ops'];
  if (!Array.isArray(ops)) return undefined;
  for (const op of ops as unknown[]) {
    if (!op || typeof op !== 'object') continue;
    const entry = op as Record<string, unknown>;
    if (entry['op'] === 'delete' && entry['dry_run'] !== true) return 'a file_ops delete removes files with no undo record';
    if ((entry['op'] === 'move' || entry['op'] === 'copy') && entry['overwrite'] === true) return `a file_ops ${String(entry['op'])} with overwrite replaces the destination with no undo record`;
  }
  return undefined;
}
