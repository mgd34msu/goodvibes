import { chmodSync, closeSync, existsSync, openSync, readdirSync, readSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import {
  ContainmentUnavailableError,
  detectBubblewrapPath,
  hasNetworkIsolationBackend,
} from './backends.ts';
import { becomePerson, secretsOf, type AsPerson } from './git-host-run.ts';
import { prepareContents, type ContentsFetch, type ContentsSource } from './git-partial-clone-fetch.ts';
import { isLfsFilter } from './command-filters.ts';
import { explainHookName, gitSettingsFiles, inBytes, UNKNOWN_TO_GIT, type GitSettings } from './git-identity.ts';
import { lfsScript, LfsSandbox, type LfsPlaces } from './git-lfs.ts';
import { inShort, isTooMuch } from './git-config-overflow.ts';
import { JOINING, mergeScript } from './git-merges.ts';
import { questionsAbout } from './git-queries.ts';
import { makeRelay, relayed, relayProgram, settingsForPerson, WITHOUT_REST, withOwnPrograms, type GitRelay, type RelayPlaces } from './git-relay.ts';
import { prepareSignIn, type GitSignIn, type SignInSource } from './git-sign-in.ts';
import { isPathAtOrInside, realPath } from './paths.ts';
import { PrivateFolder } from './private-folder.ts';
import { outOfSight, temporaryPath } from './session-folder.ts';
import { quote } from './shell.ts';
import { untilSandboxIsKnown } from './spawn.ts';
import { withinLimit } from './abortable-wait.ts';
import { wrapContainedCommand } from './wrap.ts';

/**
 * Filters are the programs Git passes files through on their way in and out of a repository: git-crypt, Git LFS and
 * the like. The ones a repository's own `.git/config` names can be written by an agent's command, so they run only in
 * the sandbox, with no network. The ones from the user's own settings run the way Git runs them, but they don't get the
 * settings of the repository that name programs, see `makeCommonFolder`. Only Git LFS has a sandbox there too, see `LfsSandbox`.
 */
export interface GitFilterInput {
  /** Where Git is started. */
  readonly cwd: string;
  /** The flags that keep the repository's configuration from starting programs, its filters among them. */
  readonly safetyFlags: readonly string[];
  /** What Git is asked to do. */
  readonly args: readonly string[];
  readonly layout: {
    readonly worktreeRoot?: string | undefined;
    readonly gitDir?: string | undefined;
    readonly commonDir?: string | undefined;
  };
  /** The folder with the files that pass through the filters, when it is another worktree than the one Git starts in. */
  readonly worktree?: string | undefined;
  /** Filters that the repository's own configuration names. */
  readonly repoFilters: readonly string[];
  /** The repository's own configuration names programs that Git LFS starts. */
  readonly repoLfsPrograms: boolean;
  /**
   * Files are stored and put back byte for byte, for a copy that is only there to be put back. Filters may leave
   * something out or be missing by then, so the repository's own stay off.
   */
  readonly exactFiles?: boolean | undefined;
  /** The environment Git gets. */
  readonly env: Readonly<Record<string, string>>;
  /** Git as a whole runs in the sandbox, where the user's own Git settings are out of sight. */
  readonly contained: boolean;
  /**
   * Git runs in a sandbox and what it starts doesn't, see `makeRelay`: the folder with the user's filters, the one with the hooks, and
   * the user's programs that join two versions of a file.
   */
  readonly relay?: (Pick<RelayPlaces, 'own' | 'hooks'> & { readonly mergePrograms: readonly string[]; readonly forLfs?: ForLfs | undefined }) | undefined;
  /**
   * The settings of the repository for a program that runs outside of any sandbox, each byte as one character: the text of the settings
   * file, and behind it those of the files that it includes, which are called `config.1` and so on.
   */
  readonly settingsOutside?: (() => readonly string[]) | undefined;
  /** Where Git gets what is missing in a partial clone. Without it, it gets it nowhere. Not when Git as a whole runs in the sandbox. */
  readonly contents?: ContentsSource | undefined;
  /** The servers that Git may sign in to, and as whom. Without it, it signs in nowhere. */
  readonly signIn?: SignInSource | undefined;
  /** For the user's own filters, which can need something from a server too. Undefined where they don't sign in. */
  readonly person?: (() => AsPerson | undefined) | undefined;
  /** Whoever asked for it no longer wants it. */
  readonly signal?: AbortSignal | undefined;
}

/** For Git LFS, when it is a filter of the person or of the computer: see `LfsSandbox`. */
export interface ForLfs extends Pick<LfsPlaces, 'shared' | 'addresses' | 'headCommit' | 'closed'> {
  readonly settings: Pick<GitSettings, 'lfsFilters' | 'withoutPrograms' | 'folders' | 'lfsStorage'>;
}

export interface GitFilterPlan {
  /** Whether a filter may run. */
  readonly active: boolean;
  /** The safety flags, with the filters that may run put back in a safe form. */
  readonly flags: readonly string[];
  /** Holds the rest of them when there are thousands. Git has to see it in its sandbox: without it, it goes by what the repository says. */
  readonly flagsFolder?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  /** Programs of the filters that the sandbox has to show when Git as a whole runs in it. */
  readonly programs: readonly string[];
  /** Whether Git as a whole has to run without network because of the filters. */
  readonly closeNetwork: boolean;
  /** When Git as a whole runs in the sandbox: what the filters need there, see `wrapContainedCommand`, and what it lies in. */
  readonly sessionFolder?: string | undefined;
  readonly ownFolder?: PrivateFolder | undefined;
  /** What starts the filters and the hooks, if there are any and the sandbox of Git isn't theirs. Its `env` is in `env`. */
  readonly relay?: GitRelay | undefined;
  /** What gets the contents that are missing. Its `flags` are in `flags`. */
  readonly contents?: ContentsFetch | undefined;
  /** What signs Git in. Its `flags` are in `flags`. */
  readonly signIn?: GitSignIn | undefined;
  /** To be told once Git runs. `id` is what all that it starts is known by. */
  readonly begun: (pid: number, id?: string) => void;
  /** Call it once Git has ended, and also when it could not be started: it clears up after the sandboxes of the filters. */
  readonly finish: () => void;
  /** What Git said, in plain words when it was a filter that failed. */
  readonly explain: (stderr: string) => string;
  /** Why GoodVibes could not reach a server for Git LFS, and what helps. */
  readonly reasons?: (() => readonly string[]) | undefined;
}

const READING = new Set(['status', 'diff', 'diff-files', 'diff-index']);
const WRITING = new Set([
  'add', 'apply', 'checkout', 'checkout-index', 'cherry-pick', 'commit', 'hash-object', 'merge', 'merge-recursive', 'merge-tree', 'read-tree', 'rebase',
  'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'update-index',
]);

/** Where the command stands, after the options for Git as a whole. */
function commandAt(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  return i;
}

/** Whether a sparse checkout can leave out files of the project that belongs to a Git folder. */
export function canLeaveOutFiles(gitDir: string | undefined): boolean {
  return gitDir !== undefined && existsSync(join(gitDir, 'info', 'sparse-checkout'));
}

/**
 * Runs Git. In a sparse checkout, `add` and `rm` would pass over files in the folders it leaves out, some without a
 * word. Git before 2.34 takes them, and doesn't know the option for it.
 */
export async function runGitAlsoOutsideSparse<T extends { readonly exitCode: number }>(
  args: readonly string[],
  gitDirOf: () => string | undefined,
  run: (args: readonly string[]) => Promise<T>,
): Promise<T> {
  const at = commandAt(args);
  if ((args[at] !== 'add' && args[at] !== 'rm') || !canLeaveOutFiles(gitDirOf())) return run(args);
  const res = await run([...args.slice(0, at + 1), '--sparse', ...args.slice(at + 1)]);
  return res.exitCode === UNKNOWN_TO_GIT ? run(args) : res;
}

function filterUse(args: readonly string[]): 'reads' | 'writes' | undefined {
  const i = commandAt(args);
  const command = args[i] ?? '';
  if (command === 'cat-file') return args[i + 1] === '--filters' ? 'writes' : undefined;
  if (command === 'worktree') return args[i + 1] === 'add' ? 'writes' : args[i + 1] === 'remove' ? 'reads' : undefined;
  return READING.has(command) ? 'reads' : WRITING.has(command) ? 'writes' : undefined;
}

/** Whether Git may pass files through filters. */
export const usesFilters = (args: readonly string[]): boolean => filterUse(args) !== undefined;

const FILTER_KEYS = ['clean', 'smudge', 'process', 'required'] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
type FilterDefinition = { -readonly [K in FilterKey]?: string } & { name: string; scopes: Set<string> };

/** All that is set for filters: by turns whose setting it is and what it says. */
async function askForFilters({ cwd, env, signal }: Pick<GitFilterInput, 'cwd' | 'env' | 'signal'>, scope: readonly string[]): Promise<readonly string[]> {
  const ask = questionsAbout(cwd, env, signal);
  const find = async (...options: readonly string[]): Promise<readonly string[] | undefined> => {
    const { exitCode, fields, why } = await ask('config', ...options, '--includes', '--null', '--get-regexp', '^filter\\.');
    if (exitCode === UNKNOWN_TO_GIT && options.includes('--show-scope')) return undefined;
    if (exitCode > 1) throw new Error(`The filters of this repository could not be found: ${why}`);
    return fields;
  };
  const found = await find(...scope, '--show-scope');
  if (found) return found;
  // Git before 2.26 doesn't say whose it is. What neither the computer nor the person has set like that counts as the repository's.
  // Asked for the person's settings, it reads only one of their two files.
  const files = gitSettingsFiles(env['HOME'] || homedir()).filter((file) => existsSync(file));
  const [all = [], ofComputer = [], ...ofPerson] = await Promise.all([find(...scope), find('--system'), ...files.map((file) => find('--file', file))]);
  return all.flatMap((entry) => [ofComputer.includes(entry) ? 'system' : ofPerson.some((entries) => entries?.includes(entry)) ? 'global' : 'local', entry]);
}

/** Git LFS packages of several systems put their filter into the settings of the computer, so those count too. */
async function readFilterDefinitions(input: Pick<GitFilterInput, 'cwd' | 'env' | 'signal'>, scope: readonly string[]): Promise<FilterDefinition[]> {
  const fields = await askForFilters(input, scope);
  const found = new Map<string, FilterDefinition>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entryScope = fields[i]!;
    const entry = fields[i + 1]!;
    if (entryScope === 'command') continue;
    const newline = entry.indexOf('\n');
    const fullKey = newline < 0 ? entry : entry.slice(0, newline);
    const dot = fullKey.lastIndexOf('.');
    const key = FILTER_KEYS.find((k) => k === fullKey.slice(dot + 1));
    const name = fullKey.slice('filter.'.length, dot);
    if (!key || !name || /[=\r\n]/.test(name)) continue;
    const def = found.get(name) ?? { name, scopes: new Set<string>() };
    def[key] = newline < 0 ? 'true' : entry.slice(newline + 1);
    def.scopes.add(entryScope);
    found.set(name, def);
  }
  return [...found.values()];
}

let systemFilters: { readonly at: number; readonly any: Promise<boolean> } | undefined;

/** Whether the computer's own Git settings name filters. Asked at most once a minute, for all repositories, so in none of them. */
function hasSystemFilters({ env, signal }: Pick<GitFilterInput, 'env' | 'signal'>): Promise<boolean> {
  const now = Date.now();
  if (!systemFilters || now - systemFilters.at > 60_000) {
    const asked = { at: now, any: readFilterDefinitions({ cwd: '/', env }, ['--system']).then((defs) => defs.length > 0) };
    systemFilters = asked;
    asked.any.catch(() => { if (systemFilters === asked) systemFilters = undefined; });
  }
  return withinLimit(systemFilters.any, signal);
}

const isTrue = (value: string | undefined): boolean => value !== undefined && /^(?:true|yes|on|[1-9]\d*)$/i.test(value.trim());

/** A program file, and not just any file that `.git/config` names to have it shown in the sandbox. */
function isProgramFile(path: string): boolean {
  let fd: number | undefined;
  try {
    const st = statSync(path);
    if (!st.isFile() || (st.mode & 0o111) === 0) return false;
    fd = openSync(path, 'r');
    const head = Buffer.alloc(4);
    if (readSync(fd, head, 0, 4, 0) < 2) return false;
    return head.toString('latin1', 0, 2) === '#!'
      || head.toString('latin1') === '\x7fELF'
      || ['cffaedfe', 'cefaedfe', 'cafebabe', 'feedfacf', 'feedface'].includes(head.toString('hex'));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The top of the Python environment a program belongs to: it needs the libraries that lie there. */
export function pythonEnvironment(program: string): string | undefined {
  const top = dirname(dirname(program));
  return existsSync(join(top, 'pyvenv.cfg')) ? top : undefined;
}

interface FilterProgram {
  /** The command with the place of its program written out, for the sandbox shows the program only there. */
  readonly command: string;
  readonly shown: readonly string[];
  /** Where the program was found, which can be a link to it. */
  readonly found?: string | undefined;
  /** The program was named and is nowhere on this computer. */
  readonly missing?: string | undefined;
}

const FIRST_WORD = /^\s*(?:"([^"$`\\]+)"|'([^']+)'|([^\s"'\\$`|&;<>()=*?[\]{}!#]+))(?=\s|$)/;

function locateProgram(command: string, path: string | undefined): FilterProgram {
  const first = FIRST_WORD.exec(command);
  if (!first) return { command, shown: [] };
  let word = first[1] ?? first[2] ?? first[3]!;
  let rest = command.slice(first[0].length);
  if (first[3]?.startsWith('~/')) word = join(process.env['HOME']?.trim() || homedir(), first[3].slice(2));
  const find = (name: string): string | null =>
    Bun.which(name, path !== undefined ? { PATH: path } : undefined);
  if (word === 'git') {
    const extension = /^\s+([a-z][\w-]*)/.exec(rest);
    const own = extension ? find(`git-${extension[1]!}`) : null;
    if (extension && own) {
      word = own;
      rest = rest.slice(extension[0].length);
    }
  }
  if (word.includes('/') && !isAbsolute(word)) return { command, shown: [] };
  const program = isAbsolute(word) ? (existsSync(word) ? word : null) : find(word);
  if (!program) return { command, shown: [], missing: word };
  if (/^\/(?:usr|bin|sbin|opt|nix\/store)\//.test(program)) return { command, shown: [], found: program };
  const real = realPath(program);
  if (!isProgramFile(real)) return { command, shown: [], found: program };
  for (const candidate of [program, real]) {
    const environment = pythonEnvironment(candidate);
    if (environment) return { command: `${quote(candidate)}${rest}`, shown: [environment], found: program };
  }
  return { command: `${quote(real)}${rest}`, shown: [real], found: program };
}

/** So many filters that each run on through all of Git get a sandbox of their own. */
const SANDBOXES_FOR_PROCESSES = 8;

const WRITTEN_AT_ONCE = 100;

/**
 * The sandbox for the filters of the repository, as a script: its first argument is the command, and those behind it are the arguments
 * of that. A sandbox takes time and memory to work out, and a repository can name thousands of filters. So those that need to see the
 * same files share one: Git runs one after the other.
 */
function sandboxScript(place: PrivateFolder, shown: readonly string[], worktree: string, commonDir: string, isolateNetwork: boolean, sessionFolder: string): string {
  const temp = detectBubblewrapPath() ? '/tmp' : temporaryPath(sessionFolder);
  const { before, command } = place.start(wrapContainedCommand(['/bin/sh', '-c', `export TMPDIR=${quote(temp)}; eval "shift; $1"`, 'sh'], {
    cwd: worktree,
    boundary: 'required',
    isolateNetwork,
    extraRwBinds: [commonDir],
    extraRoBinds: shown,
    privateTmpDir: join(sessionFolder, 'tmp'),
    sessionFolder,
    thoseLeft: place.forThoseLeft(),
  }));
  return `${before}${WITHOUT_REST}exec ${command} "$@"\n`;
}

/** The name in a flag that sets something for a filter. It can have dots, and what is set can have anything. */
const SET_FOR_FILTER = /^filter\.([^=]*)\.\w+=/;

const withoutFilters = (flags: readonly string[], names: ReadonlySet<string>): string[] => flags.filter((flag, i) => {
  const name = SET_FOR_FILTER.exec((flag === '-c' ? flags[i + 1] : flag) ?? '')?.[1];
  return name === undefined || !names.has(name);
});

/** `kept` are the filters that Git starts once for all files. */
function explainFailure(stderr: string, reasons: ReadonlyMap<string, string>, kept: readonly string[]): string {
  const whyFailed = (name: string | undefined, end: RegExp): string => {
    // The filter speaks first. Then Git repeats the whole command, which says nothing to anybody.
    const said = firstChars([...new Set(stderr
      .slice(0, stderr.search(end))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !/^(?:warning: |Preparing worktree )/.test(line)))]
      .slice(-3)
      .join(' '), 400);
    return reasons.get(name ?? '') ?? (said ? `it failed: ${said}` : 'it failed.');
  };
  const failed = /^fatal: (.+): (?:clean|smudge) filter '?(.+?)'? failed$/m.exec(stderr);
  if (failed) {
    const why = whyFailed(failed[2], /^(?:fatal: .+: (?:clean|smudge) filter |error: .*(?:filter|subprocess|cannot run ))/m);
    return `${failed[1]!} goes through the filter "${failed[2]!}" of this repository, and ${why}`;
  }
  // When one of these ends while Git waits for its first word, Git says neither which one it was nor for which file.
  const hungUp = /^fatal: the remote end hung up unexpectedly$/m;
  if (kept.length === 0 || !hungUp.test(stderr) || stderr.includes('remote repository')) return stderr;
  const names = kept.map((name) => `"${name}"`).join(' or ');
  return `A file goes through the filter ${names} of this repository, and ${whyFailed(kept.length === 1 ? kept[0] : undefined, hungUp)}`;
}

/** What each worktree has for itself, and the settings. */
const NOT_SHARED = /^(?:HEAD|commondir|config.*|gitdir|index.*)$/;

/**
 * What stands in for the Git folder that all worktrees share where a program runs outside of any sandbox, as the one of Git LFS
 * does: all of it by links, but with settings that GoodVibes has written. A command can change those of the repository at any
 * moment, and Git LFS starts programs that it finds in there. Nothing can be changed in this folder itself.
 */
export function makeCommonFolder(place: PrivateFolder, commonDir: string, settings: readonly string[]): string {
  const folder = place.makeShared('common');
  for (const name of readdirSync(commonDir)) if (!NOT_SHARED.test(name)) symlinkSync(join(commonDir, name), join(folder, name));
  settings.forEach((text, i) => writeFileSync(join(folder, i === 0 ? 'config' : `config.${i}`), Buffer.from(text, 'latin1'), { flag: 'wx', mode: 0o600 }));
  chmodSync(folder, 0o500);
  return folder;
}

/** Works out how Git has to be started so that files pass through the filters they are meant to pass through. */
export async function planGitFilters(input: GitFilterInput): Promise<GitFilterPlan> {
  const plan = await planAll(input);
  if (!isTooMuch(plan.flags)) return plan;
  let place: PrivateFolder | undefined;
  const begun = (pid: number, id?: string): void => {
    place?.begun(pid);
    plan.begun(pid, id);
  };
  const finish = (): void => {
    place?.remove();
    plan.finish();
  };
  try {
    place = await PrivateFolder.make('git-filters');
    const flagsFolder = place.makeShared('flags');
    return { ...plan, flags: inShort(plan.flags, join(flagsFolder, 'config'), input.env), flagsFolder, begun, finish };
  } catch (err) {
    finish();
    throw err;
  }
}

async function planAll(input: GitFilterInput): Promise<GitFilterPlan> {
  const { relay, contents: source, signIn: signsIn, settingsOutside, layout: { gitDir, commonDir = gitDir } } = input;
  const worktree = input.worktree ?? input.layout.worktreeRoot;
  const { plan, folder, isAnyOutside = false, lfs: lfsOfSystem = [] } = await planFilters(input);
  const own = filterUse(input.args) ? relay?.own : undefined;
  const mergePrograms = relay && worktree !== undefined && JOINING.has(input.args[commandAt(input.args)] ?? '') ? relay.mergePrograms : [];
  const isForRelay = relay !== undefined && (folder !== undefined || own !== undefined || relay.hooks !== undefined || mergePrograms.length > 0);
  if (!source && !signsIn && !isForRelay) return plan;
  let place = folder;
  let lfs: LfsSandbox | undefined;
  const finish = (): void => {
    try {
      lfs?.finish();
    } finally {
      if (place !== folder) place?.remove();
      plan.finish();
    }
  };
  try {
    place ??= await PrivateFolder.make('git-filters');
    const { path } = place;
    const contents = source && prepareContents(place, source, input.env, relay !== undefined);
    const signIn = signsIn && prepareSignIn(place, signsIn, input.env, relay !== undefined);
    const common = (own !== undefined || isAnyOutside || lfsOfSystem.length > 0) && relay && commonDir !== undefined ? makeCommonFolder(place, commonDir, settingsOutside?.() ?? []) : undefined;
    const person = source ?? signsIn ?? (common === undefined ? undefined : input.person?.());
    const made = relay && makeRelay(join(path, 'relay'), {
      own, filters: path, hooks: relay.hooks, contents: contents?.script, signIn: signIn?.script, person, worktree, common, joinsFiles: mergePrograms.length > 0,
      // A new worktree has no folder of its own in there yet.
      gitDir: input.worktree === undefined ? gitDir : commonDir,
    }, plan.flags, input.env);
    if (made?.joins && worktree !== undefined) {
      const script = mergeScript(place, mergePrograms, { ...made.joins, worktree, sessionFolder: plan.sessionFolder ?? place.makeSessionFolder() });
      writeFileSync(join(path, 'join'), Buffer.from(script, 'latin1'), { flag: 'wx', mode: 0o600 });
    }
    const forLfs = relay?.forLfs;
    const lfsFilters = own === undefined || !forLfs ? new Map<string, string>() : forLfs.settings.lfsFilters;
    if (made && common !== undefined && forLfs && gitDir !== undefined && commonDir !== undefined && lfsFilters.size + lfsOfSystem.length > 0) {
      for (const [name, program] of lfsFilters) writeFileSync(join(path, `in-${name}`), Buffer.from(lfsScript(path, program), 'latin1'), { flag: 'wx', mode: 0o600 });
      lfs = new LfsSandbox(place, {
        worktree: worktree ?? commonDir, gitDir: input.worktree === undefined ? gitDir : commonDir, commonDir, common, settings: forLfs.settings, before: input.env,
        relay: { folder: made.folder, pipes: join(made.folder, 'pipes') },
        programs: () => [...new Set([...lfsFilters.values(), ...lfsOfSystem])].map((text) => ({ ...locateProgram(text, input.env['PATH']), text })),
        shared: forLfs.shared, addresses: forLfs.addresses, headCommit: forLfs.headCommit, closed: forLfs.closed,
      });
    }
    const begun = (pid: number, id?: string): void => {
      place?.begun(pid, id);
      lfs?.begun(pid);
      if (place !== folder) plan.begun(pid, id);
    };
    const explain = (stderr: string): string => plan.explain(own === undefined ? stderr : withOwnPrograms(stderr, own));
    return {
      ...plan, flags: [...(contents?.flags ?? []), ...plan.flags, ...(signIn?.flags ?? [])],
      // Without a relay, nothing stands between Git and what it starts.
      env: { ...plan.env, ...contents?.env, ...(made ? made.env : person && secretsOf(person)) },
      ...(made ? { relay: made } : {}), contents, signIn, begun, finish, explain, reasons: () => lfs?.reasons() ?? [],
    };
  } catch (err) {
    finish();
    throw err;
  }
}

interface PlannedFilters {
  readonly plan: GitFilterPlan;
  readonly folder?: PrivateFolder | undefined;
  /** Whether there is one in `folder` that runs outside of any sandbox. */
  readonly isAnyOutside?: boolean | undefined;
  /** The programs of those from the settings of the computer that are Git LFS. */
  readonly lfs?: readonly string[] | undefined;
}

async function planFilters(input: GitFilterInput): Promise<PlannedFilters> {
  const use = filterUse(input.args);
  const { cwd, env, contained } = input;
  const { gitDir } = input.layout;
  const worktree = input.worktree ?? input.layout.worktreeRoot;
  const none: GitFilterPlan = {
    active: false, flags: input.safetyFlags, env: {}, programs: [], closeNetwork: false, begun: () => {}, finish: () => {},
    explain: (stderr) => explainHookName(stderr, input.layout.worktreeRoot ?? cwd),
  };
  if (!use || !worktree || !gitDir || (input.exactFiles && (contained || !input.repoLfsPrograms))) return { plan: none };
  const commonDir = input.layout.commonDir ?? gitDir;
  // On a computer without a sandbox. Elsewhere the relay sees to it.
  const alone = input.relay || contained ? undefined : input.person?.();
  const person = alone && /^\[filter "/m.test(alone.settings) ? alone : undefined;
  if (input.repoFilters.length === 0 && !input.repoLfsPrograms && !contained && !person && !(await hasSystemFilters(input))) {
    return { plan: none };
  }

  const programs = new Set<string>();
  const reasons = new Map<string, string>();
  const kept: string[] = [];
  // Git takes no notice of "clean" and "smudge" once "process" is set, even to nothing, so the safety flags for these go out whole.
  const setAnew = new Set<string>();
  const ownFlags: string[] = [];
  const set = (name: string, key: FilterKey, value: string): void => {
    ownFlags.push('-c', `filter.${name}.${key}=${value}`);
  };
  const repoFilters = new Set(input.repoFilters);
  let isAnyOutside = false;
  const lfs: string[] = [];
  let files = 0;
  let ownFolder: PrivateFolder | undefined;
  let sessionFolder: string | undefined;
  await untilSandboxIsKnown();
  /** With thousands of filters it takes seconds to write these, and nobody else waits for that. */
  const unwritten: Array<readonly [file: string, script: string | Uint8Array]> = [];
  const writeAll = async (): Promise<void> => {
    try {
      await Promise.all(unwritten.splice(0).map(([file, script]) => writeFile(file, script, { mode: 0o600, flag: 'wx' })));
    } catch (err) {
      ownFolder?.remove();
      throw err;
    }
  };
  /** What a script is started with, for the settings of Git, which hands on all of them together as one variable: a sandbox is too long for that. */
  const inFile = async (key: 'clean' | 'smudge' | 'process', script: string | Uint8Array, isOutside = false): Promise<string> => {
    ownFolder ??= await PrivateFolder.make('git-filters');
    isAnyOutside ||= isOutside;
    const name = `${isOutside ? 's' : 'f'}${files += 1}`;
    const file = join(ownFolder.path, name);
    unwritten.push([file, script]);
    if (input.relay) return relayed(name, key === 'process');
    const line = `/bin/sh ${quote(file)}`;
    return key === 'process' ? line : `${line.replace(/%/g, '%%')} %f`;
  };
  let before: string | undefined;
  /** The lines before a program of the person that Git starts itself. */
  const asPerson = async (one: AsPerson): Promise<string> => {
    ownFolder ??= await PrivateFolder.make('git-filters');
    // As with the relay.
    return (before ??= `${becomePerson(one, env, ownFolder.path)}
export GIT_CONFIG_PARAMETERS=${quote(settingsForPerson(input.safetyFlags, ownFolder.path, one))} GIT_NO_LAZY_FETCH=1
export GIT_DIR=${quote(input.worktree === undefined ? gitDir : commonDir)} GIT_COMMON_DIR=${quote(makeCommonFolder(ownFolder, commonDir, input.settingsOutside?.() ?? []))}
export GIT_WORK_TREE=${quote(worktree)}
`);
  };
  const isolateNetwork = hasNetworkIsolationBackend();
  /** The files with the sandboxes, by what they are for. */
  const sandboxes = new Map<string, string>();
  let processes = 0;
  for (const def of await readFilterDefinitions(input, [])) {
    if (unwritten.length >= WRITTEN_AT_ONCE) await writeAll();
    const usesLfs = /\blfs\b/.test(`${def.clean ?? ''} ${def.smudge ?? ''} ${def.process ?? ''}`);
    const fromRepo = [...def.scopes].some((scope) => scope !== 'global' && scope !== 'system')
      || (input.repoLfsPrograms && usesLfs);
    if (input.exactFiles && !(fromRepo && [...def.scopes].every((scope) => scope === 'global'))) continue;
    if (!fromRepo && !contained) {
      if (!person && !def.scopes.has('system') && !repoFilters.has(def.name)) continue; // Git reads these itself.
      setAnew.add(def.name);
      for (const key of FILTER_KEYS) {
        const value = def[key];
        if (value === undefined) continue;
        const isProgram = (input.relay || person) && key !== 'required' && value.trim() !== '';
        if (isProgram && input.relay?.forLfs && isLfsFilter(def.name, value)) {
          const program = relayProgram(value, key === 'process');
          lfs.push(program);
          ownFolder ??= await PrivateFolder.make('git-filters');
          set(def.name, key, await inFile(key, Buffer.from(lfsScript(ownFolder.path, inBytes(program)), 'latin1')));
          continue;
        }
        set(def.name, key, isProgram ? await inFile(key, `${person ? await asPerson(person) : ''}${relayProgram(value, key === 'process')}`, true) : value);
      }
      continue;
    }
    setAnew.add(def.name);

    // Where only one direction has a program, files go the other way as they are, as Git does it.
    const strict = use === 'writes' && (isTrue(def.required) || !def.process);
    const oneWay = strict && !isTrue(def.required);
    for (const key of ['clean', 'smudge', 'process'] as const) {
      if (key === 'process' && def.process === undefined) continue;
      const command = def[key]?.trim() || (oneWay && key !== 'process' ? 'cat' : '');
      let started = '';
      if (command && key === 'process') kept.push(def.name);
      if (command) {
        // From the first folder on nothing may leave this function without `finish`.
        try {
          const program = locateProgram(command, env['PATH']);
          if (program.missing) reasons.set(def.name, `its program ${basename(program.missing)} is not installed on this computer.`);
          // A Git folder made up of parts from different places could show the filter another repository.
          if (!isPathAtOrInside(gitDir, commonDir)) throw new Error('the Git folder of this repository is spread over several places.');
          ownFolder ??= await PrivateFolder.make('git-filters');
          sessionFolder ??= ownFolder.makeSessionFolder();
          // What is in sight already would be read-only as a mount of its own.
          const shown = outOfSight(program.shown);
          if (contained) {
            for (const path of shown) programs.add(path);
            started = detectBubblewrapPath() ? `export TMPDIR=/tmp; ${program.command}` : program.command;
          } else {
            const forWhat = JSON.stringify([key === 'process' ? processes++ % SANDBOXES_FOR_PROCESSES : null, ...shown]);
            let sandbox = sandboxes.get(forWhat);
            if (sandbox === undefined) {
              sandbox = join(ownFolder.path, `sandbox${sandboxes.size}`);
              writeFileSync(sandbox, sandboxScript(ownFolder, shown, worktree, commonDir, isolateNetwork, sessionFolder), { mode: 0o600, flag: 'wx' });
              sandboxes.set(forWhat, sandbox);
            }
            // Git puts the quoted name of the file where %f stands. Here it goes in as the first argument of the shell.
            const line = key === 'process' ? program.command : program.command.replace(/%([%f])/g, (_all, c: string) => (c === 'f' ? '"$1"' : '%'));
            started = await inFile(key, `exec /bin/sh ${quote(sandbox)} ${quote(line)} "$@"\n`);
          }
        } catch (err) {
          reasons.set(def.name, err instanceof ContainmentUnavailableError
            ? 'GoodVibes runs such filters only in its sandbox, which is not available on this computer.'
            : `the sandbox for it could not be set up: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      set(def.name, key, started);
    }
    set(def.name, 'required', strict ? 'true' : 'false');
  }
  await writeAll();
  if (setAnew.size === 0) return { plan: none };
  const plan: GitFilterPlan = {
    active: true,
    flags: [...withoutFilters(input.safetyFlags, setAnew), ...ownFlags],
    env: { LANGUAGE: 'C', ...(person && secretsOf(person)) },
    programs: [...programs],
    closeNetwork: contained && isolateNetwork,
    sessionFolder,
    ownFolder,
    begun: (pid, id) => ownFolder?.begun(pid, id, contained),
    finish: () => ownFolder?.remove(),
    explain: (stderr) => explainFailure(none.explain(stderr), reasons, kept),
  };
  return { plan, folder: ownFolder, isAnyOutside, lfs };
}
