import {
  closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, watch, type FSWatcher,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runBackendSyncProbe, startForAfterEnd } from './backends.ts';
import { GIT_THAT_STAYS } from './git-files.ts';
import { askGitIn, readFileAt, type GitSettingsCopy, type Settings } from './git-settings.ts';
import { STEP_MS } from './pace.ts';
import { isRefused, openForOwner, OWNER, removeIfPossible } from './rights.ts';

/**
 * What every Git of a command reports, for those that are called past the `git` of `git-command.ts`: by their full path,
 * or by a program that knows where its Git is. They find the settings closed and can't save which remote branch belongs to
 * a branch.
 *
 * Any Git writes down what it does if it is asked to (`GIT_TRACE2`): how it was called, in which repository, and that it
 * could not write the settings. GoodVibes then saves what that Git was to save. The command could write such a report
 * itself, so nothing comes of it but what a command may save anyway (see `git-settings.ts`).
 *
 * A Git that starts later has to find it saved. So each one goes on only when the reports of the ones before it have been
 * read: the last thing it opens for its reports is a named pipe, and opening one waits until somebody opens the other end.
 * GoodVibes hears that it starts at a socket, or, where a command may have none, by the file that it makes for its report.
 */
export const REPORTS = 'reports';
const GATE = 'gate';
/** What the folder of the named pipes is called, after the name of this process. */
export const GATES = 'gates';
/** The address of a socket has no room for more on macOS. */
const MAX_ADDRESS_BYTES = 103;

/**
 * Lets every Git go on that waits when GoodVibes ends, however that happens. Gives back the locks of `git-files.ts` as soon
 * as no Git works any more in the folder that they are for.
 */
const AFTER_END = `cat > /dev/null
for gate in "$1"-*/${GATE}-[01]; do
  if [ -p "$gate" ]; then
    exec 3<> "$gate"
    rm -f "$gate"
    exec 3>&-
  fi
done
rm -rf "$1-${GATES}" "$2"
is_at_work() {
  for environ in $(grep -lsF "GIT_DIR=$1" /proc/[0-9]*/environ); do
    read -r name < "\${environ%environ}comm" || continue
    case $name in
      git*) grep -qsF ${GIT_THAT_STAYS} "\${environ%environ}cmdline" || return 0 ;;
    esac
  done
  return 1
}
for locks in "$1"-*/git-*.locks "$1"-*/git-*.trees/*.locks; do
  [ -f "$locks" ] || continue
  folder=\${locks%.locks}
  step=0.1
  while is_at_work "\${folder%%.trees/*}"; do
    sleep $step || sleep 1
    # An editor can be open for hours.
    case $step in 0.1) step=0.3 ;; 0.3) step=1 ;; *) step=2 ;; esac
  done
  while IFS= read -r lock; do
    rm -rf "$lock.goodvibes" "\${lock%.lock}.goodvibes"
    [ ! -f "$lock" ] || ! IFS= read -r owner < "$lock" || [ "$owner" != "$locks" ] || rm -f "$lock"
  done < "$locks"
done`;

const namesIn = (path: string): string[] => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

const codeOf = (err: unknown): unknown => (err instanceof Error && 'code' in err ? err.code : undefined);

const openIfPossible = (path: string, rights: number): void => {
  try {
    openForOwner(path, rights);
  } catch {
    // It has gone just now, or it can't be read either.
  }
};

interface Report {
  readonly command: string;
  readonly args: readonly string[];
  /** A setting given with the call, such as `-c branch.autoSetupMerge=false`. */
  readonly given: string;
  readonly worktree: string;
  readonly isDone: boolean;
  /** Whether it could not write the settings. */
  readonly isRefused: boolean;
  /** Whether the `git` before it has given it a copy of the settings that it can write. */
  readonly isServed: boolean;
  /** In seconds, like the times in Git's own history. */
  readonly began: number;
}

/** A `git push`, whatever has called it. */
export type GitPush = Pick<Report, 'args' | 'worktree' | 'isDone' | 'began'>;

/** The words of a line as Git quotes them for a shell, up to the end of the line, and what follows. */
function wordsAt(text: string): { readonly words: readonly string[]; readonly rest: string } {
  const words: string[] = [];
  let word: string | null = null;
  let at = 0;
  for (; at < text.length && text[at] !== '\n'; at += 1) {
    if (text[at] === ' ') {
      if (word !== null) words.push(word);
      word = null;
    } else if (text[at] === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) break;
      word = (word ?? '') + text.slice(at + 1, end);
      at = end;
    } else {
      if (text[at] === '\\') at += 1;
      word = (word ?? '') + (text[at] ?? '');
    }
  }
  if (word !== null) words.push(word);
  return { words, rest: text.slice(at) };
}

const GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix']);

/** The command of a Git that was called like this, and what follows it. */
export function calledAs(words: readonly string[]): { readonly name: string; readonly args: readonly string[] } {
  const [program = '', ...args] = words;
  const itself = /(?:^|\/)git-([\w-]+)$/.exec(program)?.[1];
  if (itself) return { name: itself, args };
  while (args[0]?.startsWith('-')) {
    if (GLOBAL_WITH_VALUE.has(args[0])) args.shift();
    args.shift();
  }
  return { name: args[0] ?? '', args: args.slice(1) };
}

/** Undefined for a Git that worked in no worktree. */
export function readReport(name: string, text: string): Report | undefined {
  const start = text.indexOf('\nstart ');
  if (start < 0) return undefined;
  const { words, rest } = wordsAt(text.slice(start + '\nstart '.length));
  const line = (kind: string): string | undefined => new RegExp(`^${kind} (.*)$`, 'm').exec(rest)?.[1];
  const [, command = '', way = ''] = /^(\S+) \((.*)\)$/.exec(line('cmd_name') ?? '') ?? [];
  const worktree = wordsAt(line('worktree') ?? '').words[0];
  if (!worktree) return undefined;
  const args = words.slice(1);
  let given = '';
  while (args[0]?.startsWith('-')) {
    const [option = ''] = args.splice(0, 1);
    if (option === '-c') given += `${args[0]}\n`;
    if (GLOBAL_WITH_VALUE.has(option)) args.shift();
  }
  if (args[0] !== command) {
    const [, , ...meant] = wordsAt(line('alias') ?? '').words;
    args.splice(0, 1, ...meant);
    if (args[0] !== command) return undefined;
  }
  const [, year, month, day, hour, minute, second] = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(name) ?? [];
  return {
    command,
    args: args.slice(1),
    given,
    worktree,
    isDone: /^exit elapsed:\S+ code:0$/m.test(rest),
    isRefused: /^error .*config/m.test(rest),
    isServed: way.startsWith(`${BY_NAME}/`),
    began: Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) / 1000 || 0,
  };
}

/** What the `git` of `git-command.ts` calls itself in the reports of the Gits it starts (`GIT_TRACE2_PARENT_NAME`). */
export const BY_NAME = 'goodvibes';

/** The options of a command. The short ones can be run together, and the long ones cut short. */
function optionsOf(args: readonly string[], withValue: string, long: readonly string[]): { readonly options: ReadonlyMap<string, string>; readonly rest: readonly string[] } {
  const options = new Map<string, string>();
  const rest: string[] = [];
  const names = long.map((name) => name.replace('=', ''));
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const [, begun = '', value] = /^--([^=]*)(?:=([^]*))?$/.exec(arg) ?? [];
      const name = names.find((known) => known === begun) ?? names.find((known) => known.startsWith(begun));
      if (name === undefined) continue;
      if (value === undefined && long.includes(`${name}=`)) i += 1;
      options.set(name, value ?? (long.includes(`${name}=`) ? args[i] ?? '' : ''));
    } else if (arg.startsWith('-') && arg !== '-') {
      for (let at = 1; at < arg.length; at += 1) {
        const letter = arg[at] ?? '';
        if (!withValue.includes(letter)) {
          options.set(letter, arg.slice(at + 1));
          continue;
        }
        if (at === arg.length - 1) i += 1;
        options.set(letter, arg.slice(at + 1) || (args[i] ?? ''));
        break;
      }
    } else {
      rest.push(arg);
    }
  }
  return { options, rest };
}

const isTrue = (value: string | null): boolean => value === null || /^(?:|true|yes|on|1)$/i.test(value);

/** The remote and the branch there that a branch of a remote stands for here, as `remote.<name>.fetch` says. */
function remoteBranchOf(settings: Settings, ref: string): readonly [remote: string, merge: string] | null {
  if (ref.startsWith('refs/heads/')) return ['.', ref];
  const found: (readonly [string, string])[] = [];
  for (const [key, values] of settings) {
    const remote = /^remote\.([^]+)\.fetch$/.exec(key)?.[1];
    if (remote === undefined) continue;
    for (const value of values) {
      const [from = '', to = ''] = (value ?? '').replace(/^\+/, '').split(':');
      const [head = '', tail] = to.split('*');
      if (tail === undefined ? to === ref && to !== '' : ref.startsWith(head) && ref.endsWith(tail) && ref.length > head.length + tail.length) {
        found.push([remote, from.replace('*', () => ref.slice(head.length, ref.length - (tail ?? '').length))]);
      }
    }
  }
  return found.length === 1 ? found[0] ?? null : null;
}

function track(settings: Settings, branch: string, [remote, merge]: readonly [string, string]): void {
  settings.set(`branch.${branch}.remote`, [remote]);
  settings.set(`branch.${branch}.merge`, [merge]);
  const rebases = settings.get('branch.autosetuprebase')?.at(-1);
  if (rebases === 'always' || rebases === (remote === '.' ? 'local' : 'remote')) settings.set(`branch.${branch}.rebase`, ['true']);
}

/** One of the repositories of a command, seen from the worktree that a Git worked in. */
class Place {
  constructor(readonly repository: GitSettingsCopy, private readonly own: string) {}

  ask(...args: readonly string[]): string {
    return askGitIn(this.own, ...args)?.trimEnd() ?? '';
  }

  current(): string {
    return /^ref: refs\/heads\/(.+)$/m.exec(readFileAt(join(this.own, 'HEAD')).text.toString())?.[1] ?? '';
  }

  /** The full name of a branch as it was called. `before` is the branch that was checked out then. */
  fullName(name: string, before = 'HEAD'): string {
    const [, rest] = /^(?:HEAD|@)?((?:@\{.*)?)$/.exec(name) ?? [];
    const asked = name === '-' ? '@{-1}' : rest === undefined ? name : `${before}${rest}`;
    return asked.startsWith('-') ? '' : this.ask('rev-parse', '--symbolic-full-name', '--verify', '--quiet', asked);
  }

  /** What Git has noted about a branch since then, the last first. */
  history(ref: string, since: number): readonly string[] {
    const real = dirname(this.repository.file);
    // Nearly every other name here is the one of a file.
    if (ref !== 'HEAD' && !existsSync(join(real, 'reftable')) && !existsSync(join(real, 'logs', ref))) return [];
    return this.ask('reflog', 'show', '--date=unix', '--format=%gd %gs', ref, '--').split('\n').flatMap((line) => {
      const [, time, what] = /@\{(\d+)\} (.*)$/.exec(line) ?? [];
      return what !== undefined && Number(time) >= since ? [what] : [];
    });
  }
}

/** What a Git was to set, and what it has left undone besides. */
interface Wish {
  readonly edit: (settings: Settings) => void;
  /** The branch it was about to check out. */
  readonly checkOut?: string | undefined;
}

function wishOf(report: Report, place: Place): Wish | undefined {
  const { command, args, isRefused } = report;
  switch (command) {
    case 'branch': {
      const { options, rest } = optionsOf(args, 'u', ['set-upstream-to=', 'unset-upstream', 'move', 'copy', 'delete', 'remotes', 'track', 'no-track']);
      const has = (...names: readonly string[]): boolean => names.some((name) => options.has(name));
      const branch = rest[0] ?? place.current();
      if (has('m', 'M', 'move', 'c', 'C', 'copy')) {
        const [, , from, to] = place.history(`refs/heads/${rest.at(-1)}`, 0)
          .map((what) => /^Branch: (renamed|copied) refs\/heads\/(.+) to refs\/heads\/(.+)$/.exec(what)).find(Boolean) ?? [];
        if (!isRefused || !from || !to) return undefined;
        return {
          edit: (settings) => {
            for (const [key, values] of [...settings]) {
              if (!key.startsWith(`branch.${from}.`) || key.indexOf('.', `branch.${from}.`.length) >= 0) continue;
              settings.set(`branch.${to}.${key.slice(`branch.${from}.`.length)}`, values);
              if (!has('c', 'C', 'copy')) settings.delete(key);
            }
          },
        };
      }
      if (has('d', 'D', 'delete')) {
        if (!isRefused || has('r', 'remotes')) return undefined;
        const gone = rest.filter((name) => place.fullName(`refs/heads/${name}`) === '');
        return {
          edit: (settings) => {
            for (const key of [...settings.keys()]) if (gone.some((name) => key.slice(0, key.lastIndexOf('.')) === `branch.${name}`)) settings.delete(key);
          },
        };
      }
      const upstream = options.get('u') ?? options.get('set-upstream-to');
      if (upstream !== undefined) {
        const full = place.fullName(upstream);
        return isRefused && full && branch ? {
          edit: (settings) => {
            const found = remoteBranchOf(settings, full);
            if (found) track(settings, branch, found);
          },
        } : undefined;
      }
      if (has('unset-upstream')) {
        return isRefused ? {
          edit: (settings) => {
            settings.delete(`branch.${branch}.remote`);
            settings.delete(`branch.${branch}.merge`);
          },
        } : undefined;
      }
      return rest.length > 0 ? wishForNew(report, place, options, [branch]) : undefined;
    }
    case 'switch':
    case 'checkout': {
      const { options, rest } = optionsOf(args, 'cCbB', ['create=', 'force-create=', 'orphan=', 'track', 'no-track', 'conflict=', 'pathspec-from-file=']);
      const named = ['c', 'C', 'b', 'B', 'create', 'force-create'].flatMap((name) => options.get(name) ?? []);
      const [from = ''] = rest;
      return named.length > 0
        ? wishForNew(report, place, options, named)
        : wishForNew(report, place, options, [from, from.replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//, '')], false);
    }
    case 'push': {
      const { options, rest } = optionsOf(args, 'o', [
        'set-upstream', 'repo=', 'receive-pack=', 'exec=', 'push-option=', 'recurse-submodules=', 'all', 'branches', 'mirror', 'tags', 'delete',
      ]);
      if (!isRefused) return undefined;
      const current = place.current();
      const heads = (): string[] => place.ask('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n');
      const isAll = ['all', 'branches', 'mirror'].some((name) => options.has(name));
      const pairs = isAll ? heads().map((name) => [name, name] as const) : rest.slice(1).flatMap((spec) => {
        const [from = '', to] = spec.replace(/^\+/, '').split(':');
        const [, branch] = /^refs\/heads\/(.+)$/.exec(from ? place.fullName(from) : '') ?? [];
        const target = (to || branch)?.replace(/^refs\/heads\//, '');
        return branch && target && !target.startsWith('refs/') ? [[branch, target] as const] : [];
      });
      if (!isAll && rest.length < 2 && current) pairs.push([current, current]);
      return {
        edit: (settings) => {
          const last = (key: string): string | undefined => settings.get(key)?.at(-1) ?? undefined;
          const remote = rest[0] ?? options.get('repo') ?? last(`branch.${current}.pushremote`) ?? last('remote.pushdefault') ?? last(`branch.${current}.remote`) ?? 'origin';
          for (const [branch, target] of pairs) {
            // Of several branches, the remote may have refused one.
            if (pairs.length > 1) {
              const commits = place.ask('rev-parse', `refs/heads/${branch}`, `refs/remotes/${remote}/${target}`).split('\n');
              if (commits.length !== 2 || commits[0] !== commits[1]) continue;
            }
            track(settings, branch, [remote, `refs/heads/${target}`]);
          }
        },
      };
    }
    case 'fetch':
    case 'pull': {
      const { options, rest: [remote, ref] } = optionsOf(args, 'jsXo', [
        'set-upstream', 'depth=', 'deepen=', 'shallow-since=', 'shallow-exclude=', 'jobs=', 'upload-pack=', 'refmap=', 'server-option=', 'negotiation-tip=',
        'filter=', 'strategy=', 'strategy-option=',
      ]);
      const branch = place.current();
      return isRefused && options.has('set-upstream') && remote && ref && branch
        ? { edit: (settings) => track(settings, branch, [remote, `refs/heads/${ref.replace(/^refs\/heads\//, '')}`]) }
        : undefined;
    }
    case 'config': {
      const { options, rest } = optionsOf(args, '', ['local', 'add', 'append', 'replace-all', 'unset', 'unset-all', 'all', 'type=', 'comment=']);
      const [what = '', ...more] = rest;
      const [name = '', value] = what === 'set' || what === 'unset' ? more : rest;
      const [, branch, setting] = /^branch\.([^]+)\.([^.]+)$/i.exec(name) ?? [];
      if (!isRefused || !branch || !setting) return undefined;
      const key = `branch.${branch}.${setting.toLowerCase()}`;
      return {
        edit: (settings) => {
          if (what === 'unset' || options.has('unset') || options.has('unset-all')) settings.delete(key);
          else if (value !== undefined) settings.set(key, [...(options.has('add') || options.has('append') ? settings.get(key) ?? [] : []), value]);
        },
      };
    }
    default:
      return undefined;
  }
}

/** For a branch that was made: it follows the one it was made from, where Git would have set that. */
function wishForNew(report: Report, place: Place, options: ReadonlyMap<string, string>, names: readonly string[], isNamed = true): Wish | undefined {
  if (!report.isDone && !report.isRefused) return undefined;
  for (const name of names) {
    const from = place.history(`refs/heads/${name}`, isNamed ? 0 : report.began)
      .map((what) => /^branch: (?:Created from|Reset to) (.*)$/.exec(what)?.[1]).find((start) => start !== undefined);
    if (from === undefined) continue;
    const isCheckOut = report.command !== 'branch';
    const [, before, to] = /^checkout: moving from (.+) to (.+)$/.exec(isCheckOut ? place.history('HEAD', 0)[0] ?? '' : '') ?? [];
    const start = place.fullName(from, to === name ? before : 'HEAD');
    return {
      checkOut: report.isRefused && isCheckOut ? name : undefined,
      edit: (settings) => {
        const given = /^branch\.autosetupmerge(?:=(.*))?$/im.exec(report.given);
        const auto = given ? given[1] ?? null : settings.get('branch.autosetupmerge')?.at(-1) ?? 'true';
        // Where Git does it on its own, it has said that it could not.
        if (!report.isRefused && (given || settings.has('branch.autosetupmerge'))) return;
        const asked = options.get('track') ?? options.get('t');
        const how = asked === undefined ? auto?.toLowerCase() ?? 'true' : asked === 'inherit' ? asked : 'always';
        if (options.has('no-track') || !start) return;
        if (how === 'inherit') {
          for (const key of ['remote', 'merge']) {
            const values = settings.get(`branch.${start.replace(/^refs\/heads\//, '')}.${key}`);
            if (values) settings.set(`branch.${name}.${key}`, values);
          }
          return;
        }
        const found = remoteBranchOf(settings, start);
        if (!found || (how !== 'always' && (found[0] === '.' || (how !== 'simple' && !isTrue(how))))) return;
        if (how === 'simple' && found[1] !== `refs/heads/${name}`) return;
        track(settings, name, found);
      },
    };
  }
  return undefined;
}

/** Where the Gits of all commands say that they start, for one data folder of GoodVibes. */
class Entrance {
  readonly address: string;
  /** The Gits that have said that they start, and have not gone on yet. */
  private readonly starting = new Set<object>();
  private readonly active = new Set<GitReports>();
  private server: { stop: (closeActive?: boolean) => void } | undefined;
  /** Named pipes for the next commands. Each stays open, so that nobody who came too late waits at one. */
  private readonly free: { readonly path: string; readonly fd: number }[] = [];
  private made = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private outlook: ReturnType<typeof setTimeout> | undefined;
  private isToCheck = false;
  /** How long it took last time to see whether a Git starts. A command can make any number of files there. */
  private searchMs = 0;

  constructor(readonly folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // The socket lies in there too, unless its address would be too long.
    const place = Buffer.byteLength(join(folder, 's')) <= MAX_ADDRESS_BYTES ? folder : mkdtempSync('/tmp/goodvibes-');
    this.address = join(place, 's');
    startForAfterEnd(['sh', '-c', AFTER_END, 'sh', folder.slice(0, -GATES.length - 1), place]);
  }

  /** Puts named pipes in these places. */
  addGates(paths: readonly string[]): void {
    const missing = Math.max(0, paths.length - this.free.length);
    const made = Array.from({ length: missing }, () => this.nextPath());
    if (missing > 0 && runBackendSyncProbe(['mkfifo', '-m', '600', ...made], { stdout: 'ignore', stderr: 'ignore' }).exitCode !== 0) throw new Error('mkfifo failed');
    for (const path of paths) {
      const last = this.free.pop();
      if (last) closeSync(last.fd);
      renameSync(last?.path ?? made.pop() ?? '', path);
    }
  }

  takeBack(gate: string, fd: number): void {
    const path = this.nextPath();
    renameSync(gate, path);
    openIfPossible(path, 0o600);
    this.free.push({ path, fd });
  }

  private nextPath(): string {
    this.made += 1;
    return join(this.folder, String(this.made));
  }

  enter(reports: GitReports): void {
    this.active.add(reports);
    if (reports.heardBy === 'looking') this.lookOut(1);
    if (reports.heardBy !== 'socket' || this.server) return;
    rmSync(this.address, { force: true });
    this.server = Bun.listen({
      unix: this.address,
      socket: {
        open: (git) => {
          this.starting.add(git);
          this.letThrough(1);
        },
        // The first thing it says, it says once it is through.
        data: (git) => this.goneOn(git),
        close: (git) => {
          this.goneOn(git);
          for (const each of this.active) each.read();
        },
      },
    });
  }

  /** Something has changed in the folder with the reports of a command. A Git writes its report in several pieces. */
  hear(): void {
    if (this.isToCheck) return;
    this.isToCheck = true;
    const check = (): void => {
      this.isToCheck = false;
      this.check();
    };
    if (this.searchMs < 1) setImmediate(check);
    else setTimeout(check, 2 * this.searchMs);
  }

  private check(): void {
    if (this.isWaitedFor()) return this.letThrough(1);
    for (const each of this.active) {
      each.closeGate();
      each.read();
    }
  }

  /** For the folders that can't be watched. Less and less often, for as long as no Git starts. */
  private lookOut(step: number): void {
    clearTimeout(this.outlook);
    this.outlook = setTimeout(() => {
      if (![...this.active].some(({ heardBy }) => heardBy === 'looking')) return;
      const isOneThere = this.isWaitedFor();
      this.check();
      this.lookOut(isOneThere ? 1 : Math.min(step * 2, LONGEST_STEP_MS));
    }, Math.max(step, 2 * this.searchMs));
  }

  leave(reports: GitReports): void {
    if (!this.active.delete(reports) || this.active.size > 0) return;
    this.server?.stop(true);
    this.server = undefined;
    this.starting.clear();
    for (const timer of [this.timer, this.outlook]) clearTimeout(timer);
  }

  isWaitedFor(): boolean {
    if (this.starting.size > 0) return true;
    const began = performance.now();
    const isOneThere = [...this.active].some((each) => each.hasOneThatStarts());
    this.searchMs = performance.now() - began;
    return isOneThere;
  }

  private goneOn(git: object): void {
    if (!this.starting.delete(git) || this.isWaitedFor()) return;
    for (const each of this.active) each.closeGate();
  }

  /** One that has just said that it starts may not have come to the gate yet. So it is looked again until it is through. */
  private letThrough(step: number): void {
    for (const each of this.active) each.letThrough();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.isWaitedFor()) this.letThrough(Math.min(step * 2, LONGEST_STEP_MS));
    }, Math.max(step, 2 * this.searchMs));
  }
}

const entrances = new Map<string, Entrance>();

/** Who has to know about each Git of a command. */
export interface GitWatcher {
  /** Before it goes on. False while it has to wait. `isLast`: it has waited for as long as Git waits for a lock. */
  begin: (pid: number, isLast: boolean) => boolean;
  end: (pid: number) => void;
}

/** For how long Git tries to get the lock of a branch (`core.filesRefLockTimeout`), and how often it is tried here. */
const LOCK_WAIT_MS = 100;
const LOCK_STEP_MS = 10;
/** How often is looked, at least, whether a Git that has said that it starts has come to the gate. */
const LONGEST_STEP_MS = 64;

/** The reports of the Gits of one command. */
export class GitReports {
  readonly folder: string;
  /** Those whose reports have been read. */
  readonly pushes: GitPush[] = [];
  /** Leads to one of the two named pipes: `gate-0` or `gate-1`. */
  private readonly gate: string;
  /** Without it, no Git waits: what one could not save is saved a little later. */
  private entrance: Entrance | undefined;
  /** The pipe that those who start now wait at. */
  private now = 0;
  /** Whether those at the other pipe have not been let through yet. */
  private hasLeft = false;
  /** The other end of the other pipe, for as long as they are let through. */
  private open: number | null = null;
  /** Reports that have been read and could not be deleted. */
  private readonly done = new Set<string>();
  private readonly notes = new Set<string>();
  /** The Gits that have begun, for `watcher`, and since when the others wait. */
  private readonly begun = new Set<string>();
  private readonly waiting = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Those that have not been looked at yet since the folder was listed. */
  private left: string[] = [];
  /** How large the reports were that have been read and go on. */
  private readonly sizes = new Map<string, number>();
  /** How GoodVibes hears that a Git starts. With `watcher` there is no helper, and before Linux 7 a command has no sockets then. */
  heardBy: 'socket' | 'watching' | 'looking';
  private folderWatch: FSWatcher | undefined;

  constructor(private readonly dir: string, private readonly repositories: readonly GitSettingsCopy[], private readonly watcher?: GitWatcher | undefined) {
    this.folder = join(dir, REPORTS);
    this.gate = join(dir, GATE);
    this.heardBy = watcher ? 'watching' : 'socket';
  }

  /** The variables that make every Git report, and what the command must be able to write to for it. `isGated`: each one waits until it may go on. */
  begin(): { readonly env: Readonly<Record<string, string>>; readonly writable: readonly string[]; readonly socket?: string | undefined; readonly isGated: boolean } {
    mkdirSync(this.folder, { mode: 0o700 });
    const env = { GIT_TRACE2: this.folder, GIT_TRACE2_BRIEF: '1' };
    // The folder of a command is called like this process, with a number.
    const place = `${this.dir.slice(0, this.dir.lastIndexOf('-'))}-${GATES}`;
    try {
      let entrance = entrances.get(place);
      if (!entrance || !existsSync(place)) entrances.set(place, entrance = new Entrance(place));
      const pipes = [this.pipe(0), this.pipe(1)];
      entrance.addGates(pipes);
      symlinkSync(this.pipe(0), this.gate);
      if (this.heardBy === 'watching') this.watchFolder();
      entrance.enter(this);
      this.entrance = entrance;
      const socket = this.heardBy === 'socket' ? entrance.address : undefined;
      return {
        env: { ...env, ...(socket ? { GIT_TRACE2_PERF: `af_unix:stream:${socket}` } : {}), GIT_TRACE2_EVENT: this.gate },
        writable: [this.folder, this.gate, ...pipes],
        socket,
        isGated: true,
      };
    } catch {
      for (const path of [this.gate, this.pipe(0), this.pipe(1)]) rmSync(path, { force: true });
      return { env, writable: [this.folder], isGated: false };
    }
  }

  private watchFolder(): void {
    try {
      this.folderWatch = watch(this.folder, { persistent: false }, () => this.entrance?.hear());
      this.folderWatch.on('error', () => {
        this.heardBy = 'looking';
        this.entrance?.enter(this);
      });
    } catch {
      // The person's programs watch as many folders already as the system lets them.
      this.heardBy = 'looking';
    }
  }

  /** Whether a Git has made the file for its report and has written nothing yet: it is on its way to the gate, or waits there. */
  hasOneThatStarts(): boolean {
    if (this.heardBy === 'socket') return false;
    return (this.hasLeft && this.left.length > 0) || namesIn(this.folder).some((name) => {
      const st = this.done.has(name) || this.sizes.get(name) ? undefined : lstatSync(join(this.folder, name), { throwIfNoEntry: false });
      return st?.size === 0 && st.isFile() && isRunning(name);
    });
  }

  private pipe(i: number): string {
    return `${this.gate}-${i}`;
  }

  /**
   * Lets the Gits go on that are at the gate. Before their reports are read, everybody who comes later is sent to the other
   * pipe: a Git begins its report before it goes to the gate, so none of those at this one can get past unseen. `isForAll`:
   * also those whose report the command has deleted.
   */
  letThrough(isForAll = false): void {
    if (!this.entrance) return;
    if (!this.hasLeft) {
      if (!isForAll && namesIn(this.folder).length === 0) return;
      this.closeGate();
      const next = `${this.gate}.next`;
      rmSync(next, { force: true });
      symlinkSync(this.pipe(1 - this.now), next);
      renameSync(next, this.gate);
      this.now = 1 - this.now;
      this.hasLeft = true;
      // From here on, what counts is what is there now.
      this.left = [];
    }
    this.read();
    if (this.left.length > 0 || this.waiting.size > 0) return;
    this.hasLeft = false;
    this.open = this.openPipe(1 - this.now);
  }

  /** Once they are through. Git would have to wait if a pipe that nobody reads from were full. */
  closeGate(): void {
    if (this.open !== null) closeSync(this.open);
    this.open = null;
  }

  private openPipe(i: number): number | null {
    try {
      openIfPossible(this.pipe(i), 0o600);
      return openSync(this.pipe(i), constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
      // It is gone, so nobody waits at it.
      return null;
    }
  }

  /** Every now and then: a Git that could not say that it starts would wait for ever. */
  look(): void {
    this.letThrough(true);
    this.read();
    if (!this.entrance?.isWaitedFor()) this.closeGate();
  }

  /**
   * Reads what the Gits that have ended have left, and saves what they could not. A command can put any number of files there
   * itself, so this is done in steps, and everything else goes on in between.
   */
  read(isLast = false): void {
    // The next step comes by itself.
    if (!isLast && this.timer && this.left.length > 0) return;
    // It is GoodVibes' own, so a command that closes it only keeps its Gits from being heard.
    openIfPossible(this.folder, OWNER);
    let began: number | undefined;
    if (isLast || this.left.length === 0) this.left = [...namesIn(this.folder)].reverse();
    for (let name = this.left.pop(); name !== undefined; name = this.left.pop()) {
      if (this.done.has(name)) continue;
      const path = join(this.folder, name);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile()) {
        // No Git has made that. It goes with the folder.
        this.done.add(name);
        continue;
      }
      const isAtWork = !isLast && isRunning(name);
      if (isAtWork && this.sizes.get(name) === st.size && !this.waiting.has(name)) continue;
      const now = performance.now();
      if (!isLast && now - (began ??= now) >= STEP_MS) {
        this.left.push(name);
        break;
      }
      let report: Report | undefined;
      try {
        openIfPossible(path, 0o600);
        const text = readFileAt(path).text.toString();
        if (isAtWork && !/^atexit /m.test(text)) {
          this.sizes.set(name, st.size);
          this.letBegin(name);
          continue;
        }
        this.sizes.delete(name);
        this.waiting.delete(name);
        // Nobody waits for this one any more once its report is gone.
        if (this.begun.delete(name)) this.watcher?.end(pidOf(name));
        report = readReport(name, text);
        if (this.watcher && report && !report.isServed && /^error .*\.lock'.*Permission denied/m.test(text)) {
          this.notes.add(`Git can't change anything in the repository of ${report.worktree} when it is called by its full path. Call it as \`git\`.`);
        }
        if (report && !report.isServed) this.save(report);
      } catch (err) {
        // Another program is changing the settings now, or the command has closed a folder on the way to them.
        if ((codeOf(err) === 'EEXIST' || isRefused(err)) && !isLast) continue;
        if (codeOf(err) === 'EEXIST') this.notes.add('What a Git has set for a branch could not be saved: another program is changing the settings.');
        // The worktree it was in can be gone since.
        else if (report?.isRefused && codeOf(err) !== 'ENOENT') this.notes.add(`What a Git has set for a branch could not be saved (${err instanceof Error ? err.message : String(err)}).`);
      }
      if (report?.command === 'push') this.pushes.push(report);
      // Then all of it goes together.
      if (!isLast && !removeIfPossible(path)) this.done.add(name);
    }
    if (this.left.length > 0 || this.waiting.size > 0) this.timer ??= setTimeout(() => {
      this.timer = undefined;
      if (this.entrance) this.letThrough();
      else this.read();
    }, this.left.length > 0 ? 0 : LOCK_STEP_MS);
  }

  private letBegin(name: string): void {
    if (!this.watcher || this.begun.has(name)) return;
    const now = performance.now();
    const since = this.waiting.get(name) ?? now;
    if (this.watcher.begin(pidOf(name), now - since >= LOCK_WAIT_MS)) {
      this.waiting.delete(name);
      this.begun.add(name);
    } else this.waiting.set(name, since);
  }

  private save(report: Report): void {
    const place = this.placeOf(report.worktree);
    place?.repository.giveBackRights();
    const wish = place && wishOf(report, place);
    place?.repository.checkIsOpen();
    if (!wish) return;
    const branches = place.repository.change(wish.edit);
    if (branches.length > 0) place.repository.look();
    if (report.isRefused && branches.length > 0) this.notes.add(`Git could not save the settings of ${branches.join(', ')}. GoodVibes has saved them.`);
    const branch = wish.checkOut;
    const before = place.current() || 'HEAD';
    if (branch === undefined || before === branch) return;
    // Git stops there with the files of the new branch and the old one checked out.
    place.ask('symbolic-ref', '-m', `checkout: moving from ${before} to ${branch}`, 'HEAD', `refs/heads/${branch}`);
    this.notes.add(`Git stopped halfway when it switched to ${branch}. ${place.current() === branch
      ? 'GoodVibes has finished the switch.'
      : `The files are those of ${branch} already, but ${before} is still checked out.`}`);
  }

  private placeOf(worktree: string): Place | undefined {
    const pointer = join(worktree, '.git');
    const own = realpathSync(statSync(pointer).isDirectory()
      ? pointer
      : resolve(worktree, /^gitdir: (.+)$/m.exec(readFileAt(pointer).text.toString())?.[1] ?? '.git'));
    const repository = this.repositories.find(({ file }) => own === dirname(file) || dirname(own) === join(dirname(file), 'worktrees'));
    return repository && lstatSync(own).isDirectory() ? new Place(repository, own) : undefined;
  }

  /** Once the command has ended. Returns what the person or the model should know. */
  finish(): readonly string[] {
    this.folderWatch?.close();
    this.read(true);
    clearTimeout(this.timer);
    this.waiting.clear();
    const { entrance } = this;
    this.entrance = undefined;
    if (entrance) {
      entrance.leave(this);
      this.closeGate();
      for (const i of [0, 1]) {
        const fd = this.openPipe(i);
        try {
          if (fd !== null) entrance.takeBack(this.pipe(i), fd);
        } catch {
          if (fd !== null) closeSync(fd);
        }
      }
    }
    for (const path of [this.folder, this.gate, `${this.gate}.next`, this.pipe(0), this.pipe(1)]) removeIfPossible(path);
    return [...this.notes];
  }
}

/** The name of a report ends with the number of its process, and another one if there was something with this name. */
const pidOf = (name: string): number => Number.parseInt(/-P([0-9a-f]+)(?:\.\d+)?$/i.exec(name)?.[1] ?? '', 16) || 0;

function isRunning(name: string): boolean {
  const pid = pidOf(name);
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch (err) {
    return codeOf(err) !== 'ESRCH';
  }
}
