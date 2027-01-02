/** Folders that a command deletes, moves or copies with everything in them. A rule that refuses what is in one of them is about that too. */

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fullPath } from './deletion-paths.ts';
import { collectCombinedShellAssignments } from './destructive-ops.ts';
import { buildShellAssignedVarMap, expandShellAssignedVars } from './product-reach-paths.ts';
import { shellGlobMatches, walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import { braceValues, namesFor } from './shell-ast/brace-values.ts';
import { realPathOf } from './shell-ast/walk-paths.ts';
import { walkInput } from './tool-input.ts';

export interface WholeFolder {
  readonly path: string;
  /** Patterns of what the command leaves out. */
  readonly leftOut: readonly string[];
}

interface Named {
  /** Places among the arguments, each with the folder the command looks for it in. */
  readonly folders: ReadonlyArray<{ readonly at: number; readonly cwd: string }>;
  readonly leftOut: ReadonlyArray<{ readonly at: number; readonly pattern: string }>;
}

const IS_RECURSIVE_RE = /^(?:-[a-zA-Z]*[rRa]|--(?:recursive|archive)$)/;
/** Options of tar with a value. In the old form without a dash the values follow one after the other. */
const TAR_VALUES = 'bfgCFHIKLNTVX';
const GIT_VALUES: ReadonlySet<string> = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path']);

function operandsFrom(args: readonly string[], from: number, cwd: string): Named {
  const folders: Array<{ at: number; cwd: string }> = [];
  const leftOut: Array<{ at: number; pattern: string }> = [];
  let readsOptions = true;
  for (let at = from; at < args.length; at += 1) {
    const arg = args[at]!;
    if (readsOptions && arg === '--') {
      readsOptions = false;
    } else if (readsOptions && arg === '--exclude') {
      at += 1;
      leftOut.push({ at, pattern: args[at] ?? '' });
    } else if (readsOptions && arg.startsWith('--exclude=')) {
      leftOut.push({ at, pattern: arg.slice('--exclude='.length) });
    } else if (!readsOptions || arg === '-' || !arg.startsWith('-')) {
      folders.push({ at, cwd });
    }
  }
  return { folders, leftOut };
}

/** What is moved or copied: everything but the last one, which is where it goes, unless an option says that. */
function sourcesFrom(args: readonly string[], from: number, cwd: string, hasTargetOption = false): Named {
  const named = operandsFrom(args, from, cwd);
  const target = hasTargetOption ? args.findIndex((arg) => /^(?:-[a-zA-Z]*t|--target-directory$)/.test(arg) || arg.startsWith('--target-directory=')) : -1;
  if (target < 0) return { ...named, folders: named.folders.slice(0, -1) };
  const isNext = /^(?:-[a-zA-Z]*t|--target-directory)$/.test(args[target]!);
  return { ...named, folders: named.folders.filter(({ at }) => !isNext || at !== target + 1) };
}

function packedByTar(args: readonly string[], startsIn: string): Named | undefined {
  const folders: Array<{ at: number; cwd: string }> = [];
  const leftOut: Array<{ at: number; pattern: string }> = [];
  let cwd = startsIn;
  let packs = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    const isOldForm = at === 0 && !arg.startsWith('-');
    if (isOldForm || /^-[^-]/.test(arg)) {
      const letters = isOldForm ? arg : arg.slice(1);
      for (let i = 0; i < letters.length; i += 1) {
        const letter = letters[i]!;
        packs ||= 'cru'.includes(letter);
        if (!TAR_VALUES.includes(letter)) continue;
        const isAttached = !isOldForm && i < letters.length - 1;
        if (!isAttached) at += 1;
        if (letter === 'C') cwd = resolve(cwd, isAttached ? letters.slice(i + 1) : args[at] ?? '');
        if (!isOldForm) break;
      }
    } else if (arg.startsWith('--')) {
      const [name = '', ...rest] = arg.split('=');
      packs ||= /^--(?:create|append|update)$/.test(name);
      if (name !== '--exclude' && name !== '--directory' && name !== '--file') continue;
      if (rest.length === 0) at += 1;
      const value = rest.length > 0 ? rest.join('=') : args[at] ?? '';
      if (name === '--exclude') leftOut.push({ at, pattern: value });
      if (name === '--directory') cwd = resolve(cwd, value);
    } else {
      folders.push({ at, cwd });
    }
  }
  return packs ? { folders, leftOut } : undefined;
}

function packedByZip(args: readonly string[], cwd: string): Named | undefined {
  if (!args.some((arg) => /^-[a-zA-Z]*r|^--recurse-paths$/.test(arg))) return undefined;
  const without = args.findIndex((arg) => arg === '-x' || arg === '--exclude');
  const { folders } = operandsFrom(without < 0 ? args : args.slice(0, without), 0, cwd);
  return {
    folders: folders.slice(1),
    leftOut: without < 0 ? [] : args.slice(without + 1).map((pattern, i) => ({ at: without + 1 + i, pattern })),
  };
}

function movedByGit(args: readonly string[], startsIn: string): Named | undefined {
  let cwd = startsIn;
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-')) {
    if (args[at] === '-C') cwd = resolve(cwd, args[at + 1] ?? '');
    at += args[at] === '-C' || GIT_VALUES.has(args[at]!) ? 2 : 1;
  }
  if (args[at] === 'mv') return sourcesFrom(args, at + 1, cwd);
  return args[at] === 'rm' && !args.includes('--cached') ? operandsFrom(args, at + 1, cwd) : undefined;
}

/** Which arguments of a program name such a folder. */
function namedBy({ program, args, cwd }: WalkedProgram): Named | undefined {
  const isRecursive = args.some((arg) => IS_RECURSIVE_RE.test(arg));
  switch (program) {
    case 'rm': case 'grm': case 'srm': case 'trash': case 'trash-put':
      return operandsFrom(args, 0, cwd);
    case 'mv': case 'gmv':
      return sourcesFrom(args, 0, cwd, true);
    case 'cp': case 'gcp':
      return isRecursive ? sourcesFrom(args, 0, cwd, true) : undefined;
    case 'scp':
      return isRecursive ? sourcesFrom(args, 0, cwd) : undefined;
    case 'ditto':
      return sourcesFrom(args, 0, cwd);
    case 'rsync':
      if (!isRecursive) return undefined;
      return args.some((arg) => arg.startsWith('--del')) ? operandsFrom(args, 0, cwd) : sourcesFrom(args, 0, cwd);
    case 'tar': case 'gtar': case 'bsdtar':
      return packedByTar(args, cwd);
    case 'zip':
      return packedByZip(args, cwd);
    case '7z': case '7za': case '7zz':
      return args[0] === 'a' || args[0] === 'u' ? operandsFrom(args, 2, cwd) : undefined;
    case 'git':
      return movedByGit(args, cwd);
    case 'find':
      return args.includes('-delete') ? operandsFrom(args.slice(0, args.findIndex((arg) => /^[-(!]/.test(arg))), 0, cwd) : undefined;
    default:
      return undefined;
  }
}

/** Places among the arguments where something stands that the program is to leave out. */
export const leftOutBy = (prog: WalkedProgram): ReadonlySet<number> => new Set(namedBy(prog)?.leftOut.map(({ at }) => at));

/** Whether the command has the shell count hidden files for `*` too. */
export const isHiddenMeant = (programs: readonly WalkedProgram[]): boolean => programs.some(({ program, args }) => program === 'shopt' && args.includes('dotglob'));

/** The place a path with a pattern in it stands for, when that can be this path, or one that it is in. */
export function meantByPattern(pattern: string, path: string, withHidden: boolean): string | undefined {
  const names = path.split('/');
  const parts = pattern.split('/').slice(0, names.length);
  // The dot of a hidden file has to be written out.
  if (!withHidden && parts.some((part, at) => names[at]!.startsWith('.') && !part.startsWith('.'))) return undefined;
  const place = names.slice(0, parts.length).join('/');
  return shellGlobMatches(parts.join('/'), place) ? place : undefined;
}

/** `rules` are the folders that matter. */
export function wholeFoldersIn(commands: readonly string[], cwds: readonly string[], rules: readonly string[]): WholeFolder[] {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const found: WholeFolder[] = [];
  const placesOf = (cwd: string, value: string, pattern: { readonly withHidden: boolean } | undefined): readonly string[] => {
    try {
      // Of a link only the link itself is taken, but not with a slash behind it.
      const path = value.length > 1 && value.endsWith('/') ? realPathOf(resolve(fullPath(cwd, value, homeDir))) : fullPath(cwd, value, homeDir);
      return pattern ? rules.flatMap((rule) => meantByPattern(path, rule, pattern.withHidden) ?? []) : [path];
    } catch {
      return [];
    }
  };
  for (const command of commands) {
    for (const startsIn of cwds) {
      const { programs, assignments } = walkShellCommand(command, { cwd: startsIn, readScripts: true, ...namesFor(command, rules) });
      const withHidden = isHiddenMeant(programs);
      let values: ReadonlyMap<string, readonly string[]> | undefined;
      for (const prog of programs) {
        const named = namedBy(prog);
        if (!named) continue;
        const leftOut = named.leftOut.map(({ pattern }) => pattern);
        for (const { at, cwd } of named.folders) {
          const arg = prog.args[at]!;
          values ??= buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
          const paths = new Set([arg, ...expandShellAssignedVars(arg, values, homeDir, cwd).values]
            .flatMap((value) => braceValues(value, { cwd, names: rules }).values)
            .flatMap((value) => placesOf(cwd, value, prog.words[at + 1]?.hasUnquotedGlob ? { withHidden } : undefined)));
          for (const path of paths) found.push({ path, leftOut });
        }
      }
    }
  }
  return found;
}

/** What the input of a tool says is to be moved or copied. */
export function movedByInput(rawInput: Readonly<Record<string, unknown>> | undefined, cwd: string): WholeFolder[] {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const found: WholeFolder[] = [];
  walkInput(rawInput, undefined, (object, known, into): undefined => {
    const from = [object['source'], object['path']].find((path) => typeof path === 'string');
    if ((object['op'] === 'move' || object['op'] === 'copy') && from) found.push({ path: fullPath(cwd, from, homeDir), leftOut: [] });
    for (const inner of Object.values(object)) into(inner, known);
  });
  return found;
}

/** Whether a command leaves out this path, which is in a folder it takes. */
export function isLeftOut(path: string, { path: folder, leftOut }: WholeFolder): boolean {
  const names = path.split('/');
  const first = folder.split('/').length;
  return leftOut.some((pattern) => {
    const parts = pattern.replace(/^(?:\.?\/)+/, '').replace(/(?:\/\*{0,2})+$/, '').split('/');
    return parts.join('') !== '' && names.some((_, last) => last >= first && last + 1 >= parts.length
      && shellGlobMatches(parts.join('/'), names.slice(last + 1 - parts.length, last + 1).join('/')));
  });
}
