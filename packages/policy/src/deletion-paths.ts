/**
 * A deletion has to name what it deletes. This reads which full paths a command deletes, and sends it back
 * when it leaves that open: a wildcard, a variable, or a list made by another command.
 */

import { firstChars } from '@goodvibes/contracts';
import { isPathAtOrInside } from '@goodvibes/sandbox';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { deletionsInCode } from './code-deletions.ts';
import { commandsStartedBy } from './commands-in-code.ts';
import { isCatastrophicRmTargetPath } from './destructive-ops.ts';
import { inspectInlineCode } from './inline-code-inspection.ts';
import { neverRunAtAll } from './policy-types.ts';
import { hereText, walkShellCommand, type ShellWord, type WalkedProgram } from './shell-ast/index.ts';
import { isThere } from './shell-ast/disk-lookups.ts';
import { consumeSshClusteredFlag, SSH_VALUE_FLAG_CHARS } from './shell-ast/ssh-options.ts';
import { resolvePathFollowSymlinks } from './shell-ast/walk-paths.ts';

export interface Deletions {
  /** What to tell the agent when the actual path is not named. */
  readonly refused?: string | undefined;
  /** What it deletes is the root or home folder: the never-run list refuses that in its own words. */
  readonly rootOrHome: boolean;
  /** One of the deletions by itself is refused as something that is never run, also where `refused` is about one before it. */
  readonly isNeverRun: boolean;
  /** The full paths it deletes, links followed. */
  readonly paths: readonly string[];
}

interface Code {
  readonly language: string;
  readonly code: string;
}

export interface DeletionRequest {
  readonly commands: readonly string[];
  readonly inlineCode: readonly Code[];
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly cwd: string;
  /** Nobody can name the folder it starts in: `cwd` is the last one that was known, and paths that count from there are left out. */
  readonly isFolderUnknown?: boolean | undefined;
}

const DELETERS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'unlink', 'shred']);
const SHRED_VALUE_OPTIONS_RE = /^(?:-n|-s|--iterations|--size|--random-source)$/;
const GIT_CLEAN_VALUE_OPTIONS_RE = /^(?:-[a-df-z]*e|--e[a-z]*)$/i;
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path']);
const CONTAINER_PROGRAMS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'kubectl']);
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
/** `uv run python …`: these run the program named after `run`. */
const PROJECT_RUNNERS: ReadonlySet<string> = new Set(['uv', 'poetry', 'pipenv', 'pdm', 'rye', 'hatch', 'pixi', 'conda', 'mamba']);
const INTERPRETER_RE = /^(?:python[\d.]*|node|bun|perl|ruby|php)$/;

/** Most commands delete nothing: this keeps them from being read a second time. */
const mayDelete = (text: string): boolean =>
  text.includes("$'") || /rm|unlink|shred|delete|remove|clean/.test(text.replace(/['"\\\r\n]/g, ''));
/** What runs in these can have another root folder, or none of it is run. */
const OTHER_ROOT_RE = /\b(?:\w*chroot|bwrap|proot|firejail|unshare|nsenter|systemd-(?:run|nspawn))\b|\b(?:ba|z|da|k)?sh\s+-\w*n/;
/** For what couldn't be read to its end. */
const NAMES_DELETER_RE = /(?<![\w-])(?:rm|rmdir|unlink|shred)(?![\w-])|-delete\b|\bclean\b/;

const notRun = (why: string): string => `Not run: a deletion has to name the actual path. ${why}`;
const ROOT_OR_HOME = neverRunAtAll('deleting the whole system or your home folder');
const HIDDEN = notRun("This command doesn't show which paths it deletes. List them first, then delete them by name with rm.");
const TOO_MUCH = notRun('This one does too much to be read to its end. Do it in smaller parts.');
const GIT_CLEAN = notRun('List what this deletes with `git clean -n` and the same options, then delete those paths by name.');
const quoted = (raw: string): string => `\`${raw.length > 80 ? `${firstChars(raw, 80)}…` : raw}\``;
const isWildcard = (raw: string): string =>
  notRun(`${quoted(raw)} is a wildcard. List what it matches, then delete those paths by name, in quotes.`);
const isUnknown = (raw: string): string =>
  notRun(`${quoted(raw)} is only known while the command runs. Look up what it is first, then delete that path by name.`);
const isInUnknownFolder = (path: string): string =>
  notRun(`It isn't certain in which folder ${quoted(path)} is. Give its full path.`);

interface Operand {
  readonly value: string;
  readonly word: ShellWord | undefined;
}

/** What a program is given besides its options. */
function operandsOf(prog: WalkedProgram, from: number, valueOptions?: RegExp): Operand[] {
  const operands: Operand[] = [];
  let readsOptions = true;
  for (let i = from; i < prog.args.length; i += 1) {
    const value = prog.args[i]!;
    if (readsOptions && value === '--') {
      readsOptions = false;
    } else if (readsOptions && value.startsWith('-') && value.length > 1) {
      if (valueOptions?.test(value)) i += 1;
    } else {
      operands.push({ value, word: prog.words[i + 1] });
    }
  }
  return operands;
}

function unnamed({ value, word }: Operand): string | undefined {
  if (value === '{}' || (value === '' && word?.built)) return HIDDEN;
  const raw = word?.raw || value;
  if (word?.built || (word?.substitutions.length ?? 0) > 0 || /^~[^/]/.test(raw)) return isUnknown(raw);
  if (word?.hasUnquotedGlob || (/[@+!*?]\(/.test(raw) && !/['"\\]/.test(raw))) return isWildcard(raw);
  if (word?.fromBraceExpansion || word?.hasUnquotedBrace || word?.hasMoreWords) {
    return notRun(`${quoted(value)} comes from a {…} pattern. Write out every path.`);
  }
  return undefined;
}

/** Whether it starts with the home folder. In quotes `~` is a name like any other. */
const startsAtHome = ({ value, word }: Operand): boolean => /^~(?:\/|$)/.test(word ? word.raw : value);

/** The path that the program is given, so that `fullPath` takes nothing in it for the home folder but what the shell does. */
const pathOf = (operand: Operand): string =>
  (operand.word && /^(?:~|\$HOME)(?:\/|$)/.test(operand.value) && !startsAtHome(operand) ? `./${operand.value}` : operand.value);

/** A folder from which paths count, as far as it is certain. */
interface Folder {
  readonly cwd: string;
  readonly isKnown: boolean;
  /** Where a text starts that runs later or in another program, such as what `trap … EXIT` sets. That isn't sent back: no path is shown for it. */
  readonly isStart?: boolean | undefined;
}

interface Machine {
  readonly name: string;
  readonly cwd: string;
}

/** Where the path really is. The last part stays as written, because deleting a link deletes the link. */
export function fullPath(cwd: string, value: string, homeDir: string): string {
  const path = value.replace(/^(?:~|\$HOME)(?=\/|$)/, () => homeDir);
  const last = basename(path);
  if (!last || last === '.' || last === '..') return resolvePathFollowSymlinks(cwd, path);
  return join(resolvePathFollowSymlinks(cwd, dirname(path)), last);
}

/** Which paths an action deletes, and why it is sent back when it doesn't say. */
export function findDeletions(req: DeletionRequest): Deletions {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const startsIn: Folder = { cwd: req.cwd, isKnown: !req.isFolderUnknown };
  const paths = new Set<string>();
  let refused: string | undefined;
  let rootOrHome = false;
  let isNeverRun = false;
  const refuseEverything = (): void => {
    isNeverRun = true;
    refused ??= ROOT_OR_HOME;
  };

  const named = (operands: readonly Operand[], { cwd, isKnown, isStart }: Folder, machine?: Machine): void => {
    for (const operand of operands) {
      const path = pathOf(operand);
      if (!machine && isCatastrophicRmTargetPath(operand.word?.built ? operand.value : path, cwd, homeDir)) rootOrHome = true;
      const isFull = /^(?:\/|~(?:\/|$))/.test(path);
      const problem = unnamed(operand) ?? (isKnown || isFull || isStart ? undefined : isInUnknownFolder(operand.value));
      if (problem) refused ??= problem;
      else if (!isKnown && !isFull) continue;
      else if (!machine) paths.add(fullPath(cwd, path, homeDir));
      else paths.add(`${machine.name}:${cwd === machine.cwd || isFull ? operand.value : join(cwd, path)}`);
    }
  };
  const startsUnknown = new Set<WalkedProgram>();
  const folderOf = (prog: WalkedProgram): Folder => ({ cwd: prog.cwd, isKnown: !prog.cwdOpaque, isStart: startsUnknown.has(prog) });

  const readGit = (prog: WalkedProgram, machine?: Machine): void => {
    const shellIn = folderOf(prog);
    const home = machine ? '~' : homeDir;
    /** Where `-C` and `--work-tree` lead to from a folder. */
    const goTo = (from: Folder, operand: Operand): Folder => {
      const { value, word } = operand;
      const known = word?.built ? /^\$(?:\{(?:HOME|PWD)\}|(?:HOME|PWD))(?=\/[^$`*?[{]*$|$)/.exec(value)?.[0] : undefined;
      if (known) {
        const at: Folder = known.includes('HOME') ? { cwd: home, isKnown: true } : shellIn;
        return { ...at, cwd: join(at.cwd, value.slice(known.length)) };
      }
      if (unnamed(operand) !== undefined || (!word && /[$`]/.test(value))) return { cwd: from.cwd, isKnown: false };
      if (startsAtHome(operand)) return { cwd: join(home, value.slice(1)), isKnown: true };
      return isAbsolute(value) ? { cwd: value, isKnown: true } : { ...from, cwd: join(from.cwd, value) };
    };
    /** Git counts paths from where it works, or from the top of a work tree that is somewhere else. */
    const countsFrom = (works: Folder, workTree: Operand): Folder => {
      const top = goTo(works, workTree);
      if (!top.isKnown || !works.isKnown) {
        return { cwd: top.cwd, isKnown: false, isStart: [top, works].every((folder) => folder.isKnown || folder.isStart) };
      }
      const real = ({ cwd }: Folder): string => (machine ? cwd : resolvePathFollowSymlinks('/', cwd));
      return isPathAtOrInside(real(works), real(top)) ? works : top;
    };
    let works = shellIn;
    const given = prog.assignments?.findLast((assignment) => assignment.startsWith('GIT_WORK_TREE='));
    let workTree: Operand | undefined = given === undefined ? undefined : { value: given.slice('GIT_WORK_TREE='.length), word: undefined };
    let at = 0;
    while (at < prog.args.length && prog.args[at]!.startsWith('-')) {
      const option = prog.args[at]!;
      const next: Operand = { value: prog.args[at + 1] ?? '', word: prog.words[at + 2] };
      if (option === '-C') works = goTo(works, next);
      else if (option === '--work-tree') workTree = next;
      else if (option.startsWith('--work-tree=')) workTree = { value: option.slice('--work-tree='.length), word: prog.words[at + 1] };
      at += option === '-C' || GIT_VALUE_OPTIONS.has(option) ? 2 : 1;
    }
    const folder = workTree ? countsFrom(works, workTree) : works;
    if (prog.args[at] === 'worktree' && prog.args[at + 1] === 'remove') {
      const worktrees = operandsOf(prog, at + 2);
      // Git itself removes nothing but a worktree, so this isn't sent back. Where a path isn't certain, none is shown: for a
      // worktree that is somewhere else Git also takes the end of its path.
      const isCertain = (worktree: Operand): boolean => unnamed(worktree) === undefined && (/^(?:\/|~(?:\/|$))/.test(pathOf(worktree))
        || (folder.isKnown && (machine !== undefined || isThere(resolve(folder.cwd, worktree.value)))));
      if (worktrees.every(isCertain)) named(worktrees, folder, machine);
      return;
    }
    const isClean = prog.args[at] === 'clean';
    if (prog.args[at] !== 'rm' && !isClean) return;
    // What follows `e` in `git clean -fde node_modules` is a pattern to keep.
    const options = prog.args.slice(at + 1).map((o) => (isClean ? o.replace(/^(-[a-df-z]*)e.*$/i, '$1') : o));
    // Git takes long options cut short too: --cached, --dry-run, --pathspec-from-file, --force.
    if (options.some((o) => /^--[cd]|^-[a-z]*n[a-z]*$/i.test(o)) && !options.some((o) => o.startsWith('--no-d'))) return;
    if (options.some((o) => o.startsWith('--p'))) refused ??= HIDDEN;
    const operands = operandsOf(prog, at + 1, isClean ? GIT_CLEAN_VALUE_OPTIONS_RE : undefined);
    if (isClean) {
      const isForced = options.some((o) => /^--f|^-[a-z]*f[a-z]*$/i.test(o))
        || prog.args.some((a) => /^clean\.requireforce=(?:false|no|off|0)$/i.test(a));
      if (!isForced) return;
      // The whole folder names as little as no path at all.
      if (operands.length === 0 || operands.some(({ value }) => /^[./]*$/.test(value))) refused ??= GIT_CLEAN;
    }
    // Git matches patterns by itself, in quotes too.
    const pattern = operands.find((o) => /[*?]|^:/.test(o.value));
    if (pattern) refused ??= isWildcard(pattern.value);
    named(operands, folder, machine);
  };

  /** A command handed to another machine or a container as text. */
  const readElsewhere = (command: string, name: string): void => {
    if (mayDelete(command)) readCommand(command, { cwd: '/', isKnown: true }, { name, cwd: '/' });
  };

  const readRemote = (prog: WalkedProgram): void => {
    if (prog.program === 'ssh') {
      let at = 0;
      const skipOptions = (): void => {
        while (at < prog.args.length && prog.args[at]!.startsWith('-')) {
          at += consumeSshClusteredFlag(prog.args[at]!, prog.args[at + 1], SSH_VALUE_FLAG_CHARS).consumedNext ? 2 : 1;
        }
      };
      skipOptions();
      const host = prog.args[at] ?? '';
      at += 1;
      skipOptions();
      readElsewhere(prog.args.slice(at).join(' '), host);
      readElsewhere(hereText(prog.redirects) ?? '', host);
      return;
    }
    const started = prog.args.findIndex((a) => a === 'exec' || a === 'run');
    if (started < 0) return;
    const at = prog.args.findIndex((a, i) => i > started && (DELETERS.has(basename(a)) || SHELLS.has(basename(a))));
    if (at < 0) return;
    readElsewhere(hereText(prog.redirects) ?? '', prog.program);
    // A container that is started can have this folder in it, one that runs already has its own.
    const from: Folder = prog.args[started] === 'exec' ? { cwd: '/', isKnown: true } : { ...folderOf(prog), cwd: '/' };
    if (DELETERS.has(basename(prog.args[at]!))) named(operandsOf(prog, at + 1), from, { name: prog.program, cwd: '/' });
    else readElsewhere(prog.args.slice(at + 1).find((a) => !a.startsWith('-')) ?? '', prog.program);
  };

  const readProgram = (prog: WalkedProgram, machine?: Machine): void => {
    if (DELETERS.has(prog.program)) {
      named(operandsOf(prog, 0, prog.program === 'shred' ? SHRED_VALUE_OPTIONS_RE : undefined), folderOf(prog), machine);
    } else if (prog.program === 'git') {
      readGit(prog, machine);
    } else if (prog.program === 'find' && prog.args.includes('-delete')) {
      for (const [i, value] of prog.args.entries()) {
        if (/^[-(!]/.test(value)) break;
        const word = prog.words[i + 1];
        if (!machine && isCatastrophicRmTargetPath(word?.built ? value : pathOf({ value, word }), prog.cwd, homeDir)) rootOrHome = true;
      }
      refused ??= HIDDEN;
    } else if (!machine && (prog.program === 'ssh' || CONTAINER_PROGRAMS.has(prog.program))) {
      readRemote(prog);
    } else if (PROJECT_RUNNERS.has(prog.program) && prog.args.includes('run')) {
      const at = prog.args.findIndex((a) => DELETERS.has(basename(a)) || SHELLS.has(basename(a)) || INTERPRETER_RE.test(basename(a)));
      if (at < 0) return;
      const given = hereText(prog.redirects);
      const command = prog.words.slice(at + 1).map((word) => word.raw).join(' ');
      readCommand(given === undefined ? command : `${command} <<'GIVEN_CODE'\n${given}\nGIVEN_CODE`, folderOf(prog), machine);
    }
  };

  /** Whether a command that code starts deletes the root or home folder itself, and nothing else can be meant. */
  const deletesEverything = (command: string): boolean => {
    if (OTHER_ROOT_RE.test(command)) return false;
    const places = new Set(['/', fullPath('/', homeDir, homeDir), resolvePathFollowSymlinks('/', homeDir)]);
    return walkShellCommand(command, { cwd: '/', readScripts: false }).programs.some((prog) =>
      prog.program === 'rm' && prog.args.some((arg) => /^(?:-[^-]*[rR]|--r)/.test(arg)) && operandsOf(prog, 0).some(({ value, word }) =>
        (/^~\/*$/.test(word?.raw ?? '') || (value.startsWith('/') && !unnamed({ value, word }))) && places.has(fullPath('/', value, homeDir))));
  };

  const readCode = ({ language, code }: Code, startsIn: Folder): void => {
    if (!mayDelete(code)) return;
    if (/\brm\b/.test(code) && commandsStartedBy(code, language, homeDir).some((command) => /\brm\b/.test(command) && deletesEverything(command))) refuseEverything();
    const { found, folder } = deletionsInCode(code, language);
    const cwd = resolve(startsIn.cwd, folder ?? '');
    const isKnown = folder !== null && (startsIn.isKnown || isAbsolute(folder ?? ''));
    for (const deletion of found) {
      if ('isTooMuch' in deletion) {
        refused ??= TOO_MUCH;
      } else if ('unnamed' in deletion) {
        refused ??= deletion.unnamed ? isUnknown(deletion.unnamed) : HIDDEN;
      } else if ('command' in deletion) {
        const inside = findDeletions({ commands: [deletion.command], inlineCode: [], cwd, isFolderUnknown: !isKnown });
        if (inside.refused !== undefined) refused ??= deletion.asWritten ? isUnknown(deletion.asWritten) : inside.refused;
        if (inside.refused === undefined ? inside.rootOrHome : inside.isNeverRun && !deletion.asWritten) refuseEverything();
        for (const path of inside.paths) paths.add(path);
      } else if (isCatastrophicRmTargetPath(deletion.path, cwd, homeDir)) {
        refuseEverything();
      } else if (!isKnown && !/^[/~]/.test(deletion.path)) {
        if (folder === null || !startsIn.isStart) refused ??= isInUnknownFolder(deletion.path);
      } else {
        paths.add(fullPath(cwd, deletion.path, homeDir));
      }
    }
    for (const command of inspectInlineCode(code).commands) {
      if (mayDelete(command)) readCommand(command, { cwd, isKnown });
    }
  };

  // What a script or a build command deletes is not looked at: only what this command itself says.
  const readCommand = (command: string, from: Folder, machine?: Machine): void => {
    const how = { cwd: from.cwd, isFolderUnknown: !from.isKnown, readScripts: false };
    const short = walkShellCommand(command, how);
    const { tooDeep, carriedOut } = short.isCutShort ? walkShellCommand(command, { ...how, isToItsEnd: true }) : short;
    for (const prog of carriedOut.startsUnknown) startsUnknown.add(prog);
    for (const prog of carriedOut.programs) readProgram(prog, machine);
    if (tooDeep && NAMES_DELETER_RE.test(command.replace(/['"\\]/g, ''))) refused ??= TOO_MUCH;
    for (const code of carriedOut.codes) {
      const folder = code.by ? folderOf(code.by) : from;
      if (code.language === 'shell') {
        if (mayDelete(code.code)) readCommand(code.code, folder, machine);
      } else if (!machine) {
        readCode(code, folder);
      }
    }
  };

  const readFileOps = (input: Readonly<Record<string, unknown>>, depth: number): void => {
    const ops: unknown = input['file_ops'];
    for (const op of Array.isArray(ops) ? (ops as unknown[]) : [ops]) {
      if (!isRecord(op) || op['op'] !== 'delete' || op['dry_run'] === true) continue;
      const path = [op['path'], op['target'], op['source']].find((p) => typeof p === 'string');
      if (path === undefined) continue;
      if (isCatastrophicRmTargetPath(path, req.cwd, homeDir)) {
        refuseEverything();
      } else if (/[*?]/.test(path)) refused ??= isWildcard(path);
      else if (/\$|^~[^/]/.test(path)) refused ??= isUnknown(path);
      else paths.add(fullPath(req.cwd, path, homeDir));
    }
    for (const key of ['metadata', 'subject'] as const) {
      const nested = input[key];
      if (depth < 3 && isRecord(nested)) readFileOps(nested, depth + 1);
    }
  };

  for (const command of req.commands) {
    if (mayDelete(command)) readCommand(command, startsIn);
  }
  for (const code of req.inlineCode) readCode(code, startsIn);
  if (req.rawInput) readFileOps(req.rawInput, 0);
  return { refused, rootOrHome, isNeverRun, paths: [...paths] };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
