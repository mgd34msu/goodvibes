/**
 * Catastrophic command detectors (`rm`, raw block devices, `chmod`, system ops)
 * and unrecoverable deletion / file-operation detectors.
 */

import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import {
  checkContainerUnrecoverableArgs,
  checkDbClientUnrecoverableExpanded,
  checkFindUnrecoverableArgs,
  splitGitSubcommandOptions,
  UNRECOVERABLE_DB_CLIENTS,
} from './destructive-unrecoverable.ts';
import { canDynamicWordBeFlag, type GlobHint } from './shell-ast/option-flag-specs.ts';
import { normalizeCandidatePath } from './product-reach.ts';
import {
  buildShellAssignedVarMap,
  createSameCommandWriteState,
  expandShellAssignedVars,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  recordProgramWriteRedirects,
  recordProgramWritesForScriptCheck,
} from './product-reach-paths.ts';
import {
  expandShellBraces,
  REDIRECT_FD_PREFIX_RE,
  shellGlobMatches,
  stripRedirectFdPrefix,
  type ShellWord,
  type WalkedProgram,
} from './shell-ast/index.ts';
import { UNKNOWN_WORD } from './shell-ast/possible-values.ts';
import { remembered } from './shell-ast/judgment-cache.ts';
import { resolvePathFollowSymlinks, realPathOf } from './shell-ast/walk-paths.ts';

/**
 * Catastrophic never-run patterns enforced EVEN in `yolo` mode.
 * These are checked both on the raw command and after unwrapping shell wrappers
 * (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `nohup`, `nice`, `time`, `command`, `exec`).
 */
const CATASTROPHIC_RM_TARGETS = new Set([
  '/',
  '/*',
  '/*/',
  '/**',
  '/**/',
  '/.',
  '~',
  '~/',
  '~/*',
  '~/*/',
  '~/**',
  '~/**/',
  '$HOME',
  '$HOME/',
  '$HOME/*',
  '$HOME/*/',
  '$HOME/**',
  '${HOME}',
  '${HOME}/',
  '${HOME}/*',
  '${HOME}/*/',
  '${HOME}/**',
]);

interface HomePlaces {
  /** The home folder as it is named, and where it really is. */
  readonly normHomes: ReadonlySet<string>;
  /** Each of them, every folder above it, and the root. */
  readonly homeAncestorsSet: ReadonlySet<string>;
}

function homePlaces(homeDir: string): HomePlaces {
  const normHomes = new Set<string>();
  const addHomeVariant = (h: string): void => {
    const cleanedHome = h.length > 1 ? h.replace(/\/+$/, '') : h;
    if (cleanedHome) normHomes.add(cleanedHome);
  };
  addHomeVariant(homeDir);
  try {
    addHomeVariant(resolvePathFollowSymlinks('/', homeDir));
  } catch {
    // ignore
  }
  const homeAncestorsSet = new Set<string>(['/']);
  for (const nh of normHomes) {
    const parts = nh.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      homeAncestorsSet.add(acc);
    }
  }
  return { normHomes, homeAncestorsSet };
}

/** Nothing in it that would be more than the name itself. */
const PLAIN_PATH_RE = /^[\w@%+:.,=/-]+$/;
const PLAIN_BEGINNING_RE = /^(?!~)[\p{L}\p{M}\p{N}_@%+:.,=/ ~#-]*$/u;
/**
 * `.` or `..` behind or in a brace pattern, where it can take back what stood before it. Right behind a brace it is part of a name,
 * unless the brace can be empty or end with `/`.
 */
const hasDotsBehindBrace = (word: string): boolean => {
  const rest = word.slice(word.indexOf('{'));
  return /[{,/]\.{1,2}(?=[/{},]|$)/.test(rest) || (/\}\.{1,2}(?=[/{},]|$)/.test(rest) && /[{,/](?=[,}])/.test(rest));
};

const withSlash = (folder: string): string => (folder.endsWith('/') ? folder : `${folder}/`);

/**
 * What a word with `{…}` comes to. When there are very many values, these are the first of them and all those that can be what is
 * looked for: `leadsTo` says that of the beginning of a full path. `isUnclear`: it can't be told, or these are very many as well.
 */
function valuesOfPattern(
  word: string,
  cwd: string,
  homeDir: string,
  leadsTo: (beginning: string) => boolean,
): { readonly values: readonly string[]; readonly isUnclear: boolean } {
  const all = expandShellBraces(word, 64);
  if (!all.truncated) return { values: all.values, isUnclear: false };
  const inHome = /^(?:~|\$HOME|\$\{HOME\})\/+/.exec(word)?.[0] ?? '';
  const written = word.slice(inHome.length);
  if (/[$`\\'"]/.test(written) || hasDotsBehindBrace(written)) return { values: all.values, isUnclear: true };
  const start = inHome ? homeDir : cwd;
  const placesOf = new Map<string, readonly string[]>();
  const { values, truncated } = expandShellBraces(written, 64, {
    leads: (beginning) => {
      if (beginning === '' || !PLAIN_BEGINNING_RE.test(beginning)) return true;
      const folder = beginning.slice(0, beginning.lastIndexOf('/') + 1);
      const name = beginning.slice(folder.length);
      if (name === '..') return true;
      const places = placesOf.get(folder) ?? [resolve(start, folder), resolvePathFollowSymlinks(start, folder || '.')];
      placesOf.set(folder, places);
      return places.some((place) => leadsTo(withSlash(place) + (name === '.' ? '' : name)));
    },
  });
  return { values: [...values.map((value) => inHome + value), ...all.values], isUnclear: truncated };
}

/** Where the wildcards begin that a path ends with, such as `/*` or `/**` with a slash behind it; -1 when it ends with none. */
function endingWildcards(path: string): number {
  let at = path.length;
  while (at > 0 && (path[at - 1] === '/' || path[at - 1] === '*')) at -= 1;
  const slash = path.indexOf('/', at);
  return slash !== -1 && path.includes('*', slash) ? slash : -1;
}

export function isCatastrophicRmTargetPath(rawTarget: string, cwd: string, homeDir: string): boolean {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  if (CATASTROPHIC_RM_TARGETS.has(cleaned)) return true;
  const { normHomes, homeAncestorsSet } = remembered('places of home', homeDir, () => homePlaces(homeDir));
  if (PLAIN_PATH_RE.test(cleaned) && cwd.startsWith('/') && PLAIN_PATH_RE.test(cwd)) {
    return homeAncestorsSet.has(resolve(cwd, cleaned)) || homeAncestorsSet.has(resolvePathFollowSymlinks(cwd, cleaned));
  }
  const homeAncestors = [...homeAncestorsSet];
  const homeBasename = basename(homeDir.length > 1 ? homeDir.replace(/\/+$/, '') : homeDir);
  const matchesRootOrHomeAncestor = (resolvedPath: string, hadWildcard: boolean): boolean => {
    const norm = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/, '') : resolvedPath;
    if (norm === '/') return true;
    for (const nh of normHomes) {
      const isHomeOrAncestor = norm === nh || (norm.length > 1 && nh.startsWith(`${norm}/`));
      if (isHomeOrAncestor) return true;
      if (hadWildcard && isHomeOrAncestor) return true;
    }
    if (/[*?[]/.test(norm)) {
      for (const anc of homeAncestors) {
        if (shellGlobMatches(norm, anc)) return true;
      }
    }
    // Fail closed on Bash extglob (`@(`, `+(`, `!(`, `*(`, `?(`) anchored at `/` or an ancestor of home.
    const extglobMatch = /[@+!*?]\(/.exec(norm);
    if (extglobMatch) {
      const prefix = norm.slice(0, extglobMatch.index);
      const slashIdx = prefix.lastIndexOf('/');
      const anchor = slashIdx <= 0 ? '/' : prefix.slice(0, slashIdx);
      if (homeAncestorsSet.has(anchor)) return true;
    }
    return false;
  };
  const pattern = valuesOfPattern(cleaned, cwd, homeDir, (beginning) => homeAncestors.some((place) => withSlash(place).startsWith(beginning)));
  if (pattern.isUnclear) {
    // What very many values come to can't be told (`/{1..100}/..`, `/h*{1..100}`, `cd / && rm -rf {a1,...,a65,.}`):
    // fail closed if rooted at `/`/home, starting with `{`, containing `..`, or running from root/home ancestor.
    if (
      cleaned.startsWith('/')
      || cleaned.startsWith('~')
      || cleaned.startsWith('$HOME')
      || cleaned.startsWith('${HOME')
      || cleaned.startsWith('{')
      || cleaned.includes('..')
      || matchesRootOrHomeAncestor(resolve(cwd), true)
    ) {
      return true;
    }
    try {
      if (matchesRootOrHomeAncestor(resolvePathFollowSymlinks('/', cwd), true)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  const checkSingleVariant = (variant: string): boolean => {
    if (CATASTROPHIC_RM_TARGETS.has(variant)) return true;
    // Normalize `~`, `~<user>`, `$HOME`, `${HOME...}`, trailing wildcards (`/*`, `/*/`, `/**`, `/**/`, `*`, `*/`, `**`),
    // and resolve relative paths against walked `cwd` (both lexically and following symlinks before `..`).
    let candidate = variant;
    const isWildcard = /^\*[*/]*$/.test(candidate);
    const wildcardsAt = endingWildcards(candidate);
    const hadWildcard = isWildcard || wildcardsAt !== -1;
    if (isWildcard) {
      candidate = cwd;
    } else if (hadWildcard) {
      candidate = candidate.slice(0, wildcardsAt) || '/';
    }

    // Handle `${HOME...}` parameter expansion modifiers (`${HOME%/}`, `${HOME:-/}`, `${HOME//...}`, etc.)
    const homeParamMatch = /^\$\{HOME(?:\[[^\]]*\])?(?:([:#%/+?=^,@-])([^}]*))?\}(.*)$/.exec(candidate);
    if (homeParamMatch) {
      const op = homeParamMatch[1];
      const opArg = homeParamMatch[2];
      const tail = homeParamMatch[3] ?? '';
      const expandedHome = tail.startsWith('/') ? `${homeDir}${tail}` : `${homeDir}/${tail}`;
      if (tail === '' || matchesRootOrHomeAncestor(resolve(expandedHome), hadWildcard)) {
        return true;
      }
      if ((op === ':' || op === '-' || op === '=' || op === '+') && opArg !== undefined) {
        const alt = op === ':' && (opArg.startsWith('-') || opArg.startsWith('=') || opArg.startsWith('+'))
          ? opArg.slice(1)
          : opArg;
        if (alt && checkSingleVariant(`${alt}${tail}`)) return true;
      }
    }
    // Handle fallback parameter expansions like `${UNSET:-/}` or `${UNSET:-~}`
    const genericDefaultMatch = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?:?[-=+]([^}]*)\}(.*)$/.exec(candidate);
    if (genericDefaultMatch) {
      const alt = genericDefaultMatch[1] ?? '';
      const tail = genericDefaultMatch[2] ?? '';
      if (alt && checkSingleVariant(`${alt}${tail}`)) return true;
    }

    // Handle Bash tilde expansions: `~+` ($PWD), `~-` ($OLDPWD — fail closed), and named-user `~<user>`
    if (candidate.startsWith('~') && candidate !== '~' && !candidate.startsWith('~/')) {
      if (candidate === '~-' || candidate.startsWith('~-/')) {
        return true;
      }
      if (candidate === '~+' || candidate.startsWith('~+/')) {
        const tail = candidate === '~+' ? '.' : candidate.slice(3);
        const resolvedPwd = resolve(cwd, tail);
        if (matchesRootOrHomeAncestor(resolvedPwd, hadWildcard)) return true;
        try {
          const followedPwd = resolvePathFollowSymlinks(cwd, tail);
          if (followedPwd !== resolvedPwd && matchesRootOrHomeAncestor(followedPwd, hadWildcard)) return true;
        } catch {
          // keep lexical check
        }
        return false;
      }
      const slash = candidate.indexOf('/');
      const userPart = slash >= 0 ? candidate.slice(1, slash) : candidate.slice(1);
      const rest = slash >= 0 ? candidate.slice(slash + 1) : '';
      if (!userPart || /[*?[{]|[@+!]\(/.test(userPart)) {
        return true;
      }
      const synRoot = '/__gv_tilde_user__/u';
      const synResolved = rest ? resolve(synRoot, rest) : synRoot;
      if (synResolved === synRoot || !synResolved.startsWith(`${synRoot}/`)) {
        return true;
      }
      if (userPart === homeBasename) {
        const lexSelf = resolve(homeDir, rest);
        if (matchesRootOrHomeAncestor(lexSelf, hadWildcard)) return true;
        try {
          const followedSelf = resolvePathFollowSymlinks(homeDir, rest);
          if (followedSelf !== lexSelf && matchesRootOrHomeAncestor(followedSelf, hadWildcard)) return true;
        } catch {
          // keep lexical check
        }
      }
      return false;
    }

    let rawBase = cwd;
    let rawTail = candidate;
    let lexicalCandidate: string;
    if (candidate === '~' || candidate === '$HOME' || candidate === '${HOME}') {
      rawBase = homeDir;
      rawTail = '.';
      lexicalCandidate = homeDir;
    } else if (candidate.startsWith('~/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(2);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else if (candidate.startsWith('$HOME/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(6);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else if (candidate.startsWith('${HOME}/')) {
      rawBase = homeDir;
      rawTail = candidate.slice(8);
      lexicalCandidate = resolve(homeDir, rawTail);
    } else {
      lexicalCandidate = resolve(cwd, candidate);
    }
    if (matchesRootOrHomeAncestor(lexicalCandidate, hadWildcard)) return true;
    try {
      const followedCandidate = resolvePathFollowSymlinks(rawBase, rawTail);
      if (followedCandidate !== lexicalCandidate && matchesRootOrHomeAncestor(followedCandidate, hadWildcard)) {
        return true;
      }
    } catch {
      // keep lexical check
    }
    return false;
  };
  // The shell leaves out a value that comes to nothing.
  return pattern.values.some((value) => value !== '' && checkSingleVariant(value));
}

export function collectCombinedShellAssignments(
  assignments: readonly string[],
  programs: readonly WalkedProgram[],
): string[] {
  const combined = [...assignments];
  for (const prog of programs) {
    if (
      prog.program === 'export'
      || prog.program === 'declare'
      || prog.program === 'typeset'
      || prog.program === 'local'
      || prog.program === 'readonly'
    ) {
      for (const a of prog.args) {
        if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(a)) {
          combined.push(a);
        }
      }
    }
  }
  return combined;
}

function targetIsCatastrophicOrUnresolvableDynamic(
  rawTarget: string,
  built: boolean,
  cwd: string,
  homeDir: string,
  assignedMap: ReadonlyMap<string, readonly string[]>,
  deletes = true,
): boolean {
  if (isCatastrophicRmTargetPath(rawTarget, cwd, homeDir)) return true;
  const exp = expandShellAssignedVars(rawTarget, assignedMap, homeDir, cwd);
  if (exp.values.some((cand) => isCatastrophicRmTargetPath(cand, cwd, homeDir))) {
    return true;
  }
  if (!built) return false;
  if (exp.truncated) return true;
  if (deletes) {
    // A value nobody knows yet is not root or home by itself, but `"$DIR/"` and `"$DIR"/*` are root when it is empty.
    return exp.values.some((cand) => {
      const whenEmpty = withoutUnknownValues(cand);
      return whenEmpty === undefined || isCatastrophicRmTargetPath(whenEmpty, cwd, homeDir);
    });
  }
  return exp.hasOpaqueAssignedVar || exp.hasUnresolvedVar || exp.hasUnsupportedExpansion
    || exp.values.some((cand) => cand.includes('$') || cand.includes('`'));
}

/** A word with everything that is only known while the command runs left out, or undefined when that can't be told apart. */
function withoutUnknownValues(word: string): string | undefined {
  const rest = word
    .replace(/\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|`[^`]*`/g, '')
    .replace(/\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-]/g, '');
  return /[$`]/.test(rest) ? undefined : rest;
}

/** Only `.`, `..` and wildcards: in a folder that isn't known, this can be everything in root or home. */
const WHOLE_FOLDER_RE = /^(?:(?:\.{1,2}|\.?\*+)(?:\/+|$))+$/;

interface ExpandedArgToken {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
  readonly hasUnquotedGlob?: GlobHint | undefined;
}

function isWordStrictlySingleTokenQuoted(word: ShellWord | undefined): boolean {
  if (!word) return false;
  const raw = word.raw;
  if (raw.length < 2) return false;
  if (raw.startsWith("'") && raw.endsWith("'") && raw.indexOf("'", 1) === raw.length - 1) {
    return true;
  }
  if (!raw.startsWith('"') || !raw.endsWith('"')) return false;
  let depth = 0;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"' && depth === 0) return false;
    if (ch === '$' && (raw[i + 1] === '(' || raw[i + 1] === '{')) {
      depth += 1;
      i += 1;
      continue;
    }
    if (depth > 0 && (ch === ')' || ch === '}')) {
      depth -= 1;
    }
  }
  if (depth !== 0) return false;
  if (/\$(?:@|\*|\{[^}]*(?:\[@\]|\[\*\]|[@*])\})/.test(raw)) return false;
  return true;
}

/** Stands for a word that a value comes into. */
const SOME_WORD = 'gv-word';

function expandProgramArgCandidates(
  prog: WalkedProgram,
  assignedMap: ReadonlyMap<string, readonly string[]>,
  homeDir: string,
  cwd: string,
  onlyAsWritten = false,
): {
  readonly combos: readonly (readonly ExpandedArgToken[])[];
  readonly truncated: boolean;
  /** All that each word can be, in one line: where there are too many combinations, one of them does nothing that this doesn't. */
  readonly all: readonly ExpandedArgToken[];
} {
  // Fast O(N) path when no argument is dynamically built
  let anyBuilt = false;
  for (let idx = 0; idx < prog.args.length; idx += 1) {
    if (prog.words[idx + 1]?.built) {
      anyBuilt = true;
      break;
    }
  }
  if (!anyBuilt) {
    const single: ExpandedArgToken[] = prog.args.map((tok, idx) => ({
      value: tok,
      built: tok === UNKNOWN_WORD,
      unresolved: tok === UNKNOWN_WORD,
      canSplit: false,
      argIdx: idx,
      ...(prog.words[idx + 1]?.hasUnquotedGlob ? { hasUnquotedGlob: prog.words[idx + 1]!.raw } : {}),
    }));
    return { combos: [single], truncated: false, all: single };
  }

  const MAX_COMBOS = 16;
  let combos: ExpandedArgToken[][] = [[]];
  const all: ExpandedArgToken[] = [];
  let truncated = false;
  for (let idx = 0; idx < prog.args.length; idx += 1) {
    const tok = prog.args[idx]!;
    const word = prog.words[idx + 1];
    const built = word?.built ?? false;
    const globFlag = word?.hasUnquotedGlob ? { hasUnquotedGlob: word.raw } : {};
    let choices: ExpandedArgToken[][];
    if (!built) {
      choices = [[{ value: tok, built: false, unresolved: false, canSplit: false, argIdx: idx, ...globFlag }]];
    } else if (onlyAsWritten) {
      // A variable that nothing sets can be an option as well.
      const isOpen = expandShellAssignedVars(tok, assignedMap, homeDir, cwd).hasUnresolvedVar;
      choices = [[{ value: SOME_WORD, built: isOpen, unresolved: isOpen, canSplit: false, argIdx: idx }]];
    } else {
      const exp = expandShellAssignedVars(tok, assignedMap, homeDir, cwd);
      const unresolved =
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || Boolean(word?.truncated)
        || (word?.substitutions.length ?? 0) > 0
        || exp.values.some((v) => v.includes('$') || v.includes('`'));
      const canSplit = !isWordStrictlySingleTokenQuoted(word);
      choices = [];
      const seenKey = new Set<string>();
      const isAlone = exp.values.length + (unresolved ? 1 : 0) === 1;
      const pushChoice = (items: ExpandedArgToken[]): void => {
        const key = isAlone ? '' : items.map((it) => `${it.unresolved ? 'U' : 'C'}:${it.value}`).join('\0');
        if (seenKey.has(key)) return;
        seenKey.add(key);
        choices.push(items);
      };
      for (const v of exp.values) {
        if (v.includes('$') || v.includes('`')) continue;
        if (canSplit) {
          const parts = v.trim().split(/\s+/).filter(Boolean);
          pushChoice(parts.map((p) => ({ value: p, built: false, unresolved: false, canSplit: false, argIdx: idx, ...globFlag })));
        } else {
          pushChoice([{ value: v, built: false, unresolved: false, canSplit: false, argIdx: idx, ...globFlag }]);
        }
      }
      if (unresolved || choices.length === 0) {
        pushChoice([{ value: tok, built: true, unresolved: true, canSplit, argIdx: idx, ...globFlag }]);
      }
    }
    // The end of the options is only certain where the word can be nothing else.
    for (const item of choices.flat()) if (choices.length === 1 || item.value !== '--') all.push(item);
    if (choices.length === 1) {
      const only = choices[0]!;
      if (only.length > 0) {
        for (const prefix of combos) {
          for (const item of only) prefix.push(item);
        }
      }
    } else {
      const nextCombos: ExpandedArgToken[][] = [];
      for (const prefix of combos) {
        for (const choice of choices) {
          if (nextCombos.length >= MAX_COMBOS) {
            truncated = true;
            break;
          }
          nextCombos.push(choice.length === 0 ? [...prefix] : [...prefix, ...choice]);
        }
        if (nextCombos.length >= MAX_COMBOS) break;
      }
      combos = nextCombos;
    }
  }
  return { combos, truncated, all };
}

const WORDS_MATTER: ReadonlySet<string> = new Set(['rm', 'chmod', 'tee', 'dd', 'find']);

/** Without those that stand there a second time: the same words with the same values come out the same, and long values take long. */
function eachOnce(programs: readonly WalkedProgram[]): readonly WalkedProgram[] {
  const seen = new Set<string>();
  return programs.filter((prog) => {
    if (!WORDS_MATTER.has(prog.program) || !prog.words.some(({ built }) => built)) return true;
    // `at` is only the place where a word stands.
    const text = JSON.stringify(prog, (key, value: unknown) => (key === 'at' ? undefined : value));
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

/**
 * With `onlyAsWritten` nothing is said of words that a value comes into. Without it such a word counts as all that its names are set to
 * anywhere, and as the worst it can be where that isn't known.
 */
export function hasCatastrophicRmInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
  onlyAsWritten = false,
): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  for (const prog of eachOnce(programs.filter(({ program }) => program === 'rm'))) {
    const cwd = prog.cwd || defaultCwd;
    const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd, onlyAsWritten);
    for (const combo of expanded.truncated ? [expanded.all] : expanded.combos) {
      let hasRecursive = false;
      const unresolvedPreDashArgIndices: number[] = [];
      let afterDoubleDash = false;
      const targets: Array<{ readonly value: string; readonly built: boolean; readonly argIdx: number }> = [];
      for (const item of combo) {
        const tok = item.value;
        const built = item.built;
        if (!afterDoubleDash && !item.unresolved && tok === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && canDynamicWordBeFlag(tok, false, item.hasUnquotedGlob)) {
          hasRecursive = true;
        }
        if (!afterDoubleDash && item.unresolved) {
          unresolvedPreDashArgIndices.push(item.argIdx);
          if (tok.startsWith('-') && tok.length > 1) {
            hasRecursive = true;
            continue;
          }
          targets.push({ value: tok, built: true, argIdx: item.argIdx });
          continue;
        }
        if (!afterDoubleDash && tok.startsWith('--')) {
          if (matchesBoolLongOpt(tok, '--recursive', 3) || built) hasRecursive = true;
          continue;
        }
        if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
          if (/[rR]/.test(tok) || built) hasRecursive = true;
          continue;
        }
        targets.push({ value: tok, built, argIdx: item.argIdx });
      }
      if (!hasRecursive && unresolvedPreDashArgIndices.length > 0) {
        if (unresolvedPreDashArgIndices.length >= 2) {
          hasRecursive = true;
        } else {
          const soleIdx = unresolvedPreDashArgIndices[0]!;
          if (
            targets.some(
              (t) => t.argIdx !== soleIdx && targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap),
            )
          ) {
            hasRecursive = true;
          }
        }
      }
      if (
        hasRecursive
        && targets.some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
      ) {
        return true;
      }
      if (
        prog.cwdOpaque === true
        && !onlyAsWritten
        && hasRecursive
        && targets.some((t) => {
          const cleaned = (withoutUnknownValues(t.value) ?? '*').trim().replace(/^["']|["']$/g, '');
          return WHOLE_FOLDER_RE.test(cleaned) || /^[{]|^[@+!*?]\(/.test(cleaned);
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

/** The lines of a text in which that stands, as they are there. The whole text where a value in braces goes over several lines. */
function linesWith(name: string, text: string): string {
  if (/\$\{[A-Za-z_][^}\n]*\n/.test(text)) return text;
  let lines = '';
  for (let at = text.indexOf(name), end = 0; at >= 0; at = text.indexOf(name, end)) {
    end = text.indexOf('\n', at) + 1 || text.length;
    lines += text.slice(text.lastIndexOf('\n', at) + 1, end);
  }
  return lines;
}

/** The commands of a text in whose lines that stands, each by itself. Where a line ends in a backslash, the next one belongs to it. */
function commandsIn(text: string, name: string): string[] {
  const joined = linesWith(name, text.replace(/\\\r?\n/g, ''));
  const savedParams: string[] = [];
  const withSavedParams = joined.includes('${') && joined.includes('}')
    ? joined.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}/g, (m) => {
        const idx = savedParams.length;
        savedParams.push(m);
        return `__GV_PARAM_${idx}__`;
      })
    : joined;
  return withSavedParams
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`]/g, ' ; ')
    // Within a word they are part of a name. What stands before the sign is looked at after it, as few places have one.
    .replace(/\{(?<![^\s;&|"']\{)(?=\s)|\}(?<![^\s;&|]\})(?![^\s;&|"'])/g, ' ; ')
    .replace(/__GV_PARAM_(\d+)__/g, (_, idx: string) => savedParams[Number.parseInt(idx, 10)] ?? '')
    // `\;` ends the command of `find -exec`.
    .split(/\\?(?:&&|\|\||[;|\r\n])/)
    .flatMap(splitAtAmpersands);
}

/** In `2>&1` and `&>log` the sign belongs to where the output goes, and in `rm "R&D" b` to a name. */
function splitAtAmpersands(text: string): string[] {
  if (!text.includes('&')) return [text];
  const commands: string[] = [];
  let begin = 0;
  let isProgramNamed = false;
  /** The one that a name behind the program began with. */
  let quote: string | undefined;
  for (const { 0: sign, index } of text.matchAll(/\b(?:rm|chmod)["']?\s|["']|(?<![<>\\])&(?!>)/g)) {
    if (sign === '&') {
      if (quote !== undefined) continue;
      commands.push(text.slice(begin, index));
      begin = index + 1;
      isProgramNamed = false;
    } else if (sign !== '"' && sign !== "'") {
      isProgramNamed = true;
      // A name can end with these letters, as in `rm "how to rm" & ls`.
      if (quote !== undefined && sign.includes(quote)) quote = undefined;
    } else if (sign === quote) {
      quote = undefined;
    } else if (quote === undefined && isProgramNamed && beginsName(text, index)) {
      quote = sign;
    }
  }
  return [...commands, text.slice(begin)];
}

/** Whether a name begins with the quotation mark there. In front of an & it can also be the end of a text, as in `echo "rm x"& ls`. */
function beginsName(text: string, at: number): boolean {
  const next = text.charAt(at + 1);
  if (next !== '&') return /\S/.test(next);
  const end = text.indexOf(text.charAt(at), at + 1);
  return end !== -1 && (/[\s\\]/.test(text.charAt(at - 1)) || !/\s/.test(text.slice(at, end)));
}

/** Without the quotation marks behind it, of which there can be several in code: `system("rm -rf \"a & b\" \"/\"")`. */
function withoutQuotesBehind(word: string): string {
  let end = word.length;
  while (end > 0 && '"\''.includes(word.charAt(end - 1))) {
    end -= 1;
    while (word.charAt(end - 1) === '\\') end -= 1;
  }
  return word.slice(0, end);
}

/** Where `name` stands as a program. In code there can be several quotation marks and backslashes in front of it. */
const programAt = (tokens: readonly string[], name: string): number => tokens.findIndex((token) => {
  if (!token.includes(name)) return false;
  const bare = withoutQuotesBehind(token);
  return bare.endsWith(name) && /^[\\"']*(?:(?:\/usr)?\/bin\/)?$/.test(bare.slice(0, -name.length));
});

export function hasCatastrophicRm(command: string, defaultCwd = process.cwd()): boolean {
  if (!command.includes('rm')) return false;
  const homeDir = process.env['HOME']?.trim() || homedir();
  for (const seg of commandsIn(command, 'rm')) {
    if (!seg.includes('rm')) continue;
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const rmIdx = programAt(tokens, 'rm');
    if (rmIdx < 0) continue;
    let hasRecursive = false;
    let afterDoubleDash = false;
    const targets: string[] = [];
    for (let i = rmIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      const strippedEmpty = tok.replace(/^(?:''|"")+/, '');
      const tokHasGlob = !(strippedEmpty.startsWith("'") || strippedEmpty.startsWith('"')) && /[*?[]|[@+!*?]\(/.test(strippedEmpty);
      if (!afterDoubleDash && canDynamicWordBeFlag(tok, false, tokHasGlob ? tok : false)) {
        hasRecursive = true;
      }
      if (!afterDoubleDash && tok.startsWith('--')) {
        if (matchesBoolLongOpt(tok, '--recursive', 3)) hasRecursive = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecursive && targets.some((t) => isCatastrophicRmTargetPath(withoutQuotesBehind(t), defaultCwd, homeDir))) {
      return true;
    }
  }
  return false;
}

const RAW_BLOCK_DEVICE_PATH_RE = /^\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+|disk\/.+|mapper\/.+)$/;
const SAMPLE_RAW_BLOCK_DEVICES: readonly string[] = [
  '/dev/sda', '/dev/sda1', '/dev/nvme0n1', '/dev/nvme0n1p1', '/dev/hda', '/dev/vda', '/dev/xvda',
  '/dev/mmcblk0', '/dev/disk0', '/dev/rdisk0', '/dev/loop0', '/dev/md0', '/dev/dm-0',
  '/dev/disk/by-uuid/0000', '/dev/disk/by-id/scsi-0', '/dev/mapper/root',
];

function isRawBlockDeviceTarget(rawTarget: string, cwd: string): boolean {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const isDevDir = (dir: string): boolean => {
    const norm = resolve(dir);
    if (norm === '/dev' || norm.startsWith('/dev/')) return true;
    try {
      const real = realPathOf(norm);
      return real === '/dev' || real.startsWith('/dev/');
    } catch {
      return false;
    }
  };
  const pattern = valuesOfPattern(cleaned, cwd, process.env['HOME']?.trim() || homedir(), (beginning) =>
    beginning.startsWith('/dev/') || '/dev/'.startsWith(beginning));
  if (
    pattern.isUnclear
    && (cleaned.includes('/dev') || cleaned.includes('..') || cleaned.startsWith('{') || isDevDir(cwd))
  ) {
    return true;
  }
  const matchesBlockDevice = (target: string): boolean => {
    if (RAW_BLOCK_DEVICE_PATH_RE.test(target) || target.startsWith(`/dev/${UNKNOWN_WORD}`)) return true;
    if (target.startsWith('/dev/') && /[@+!*?]\(/.test(target)) {
      return true;
    }
    if (/[*?[]/.test(target) && target.startsWith('/dev/')) {
      if (SAMPLE_RAW_BLOCK_DEVICES.some((sample) => shellGlobMatches(target, sample))) {
        return true;
      }
    }
    return false;
  };
  for (const variant of pattern.values) {
    const lexicalTarget = resolve(cwd, variant);
    if (matchesBlockDevice(lexicalTarget)) return true;
    try {
      const followedTarget = resolvePathFollowSymlinks(cwd, variant);
      if (followedTarget !== lexicalTarget && matchesBlockDevice(followedTarget)) return true;
    } catch {
      // keep lexical check
    }
  }
  return false;
}

function isRawBlockDeviceTargetOrDynamic(
  rawTarget: string,
  built: boolean,
  cwd: string,
  homeDir: string,
  assignedMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (isRawBlockDeviceTarget(rawTarget, cwd)) return true;
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const exp = expandShellAssignedVars(cleaned, assignedMap, homeDir, cwd);
  if (exp.values.some((cand) => isRawBlockDeviceTarget(cand, cwd))) return true;
  if (built) {
    const targetsDevPrefix = (val: string): boolean => {
      const t = val.trim().replace(/^["']|["']$/g, '');
      return t === '/dev' || t.startsWith('/dev/') || /^\/dev[$`*?[{]/.test(t);
    };
    const isDevCwd = (dir: string): boolean => {
      const norm = resolve(dir);
      if (norm === '/dev' || norm.startsWith('/dev/')) return true;
      try {
        const real = realPathOf(norm);
        return real === '/dev' || real.startsWith('/dev/');
      } catch {
        return false;
      }
    };
    if (targetsDevPrefix(cleaned) || exp.values.some((v) => targetsDevPrefix(v))) {
      // Dynamic write under `/dev/`: fail closed unless every concrete expansion proved clear of raw block devices.
      if (
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || cleaned.includes('$(')
        || cleaned.includes('`')
      ) {
        return true;
      }
    }
    if (isDevCwd(cwd) && !isAbsolute(cleaned)) {
      if (
        exp.truncated
        || exp.hasOpaqueAssignedVar
        || exp.hasUnresolvedVar
        || exp.hasUnsupportedExpansion
        || cleaned.includes('$(')
        || cleaned.includes('`')
      ) {
        return true;
      }
    }
    if (
      (exp.truncated || exp.hasOpaqueAssignedVar || exp.hasUnresolvedVar || exp.hasUnsupportedExpansion)
      && (cleaned.includes('/dev') || exp.values.some((v) => v.includes('/dev')))
    ) {
      return true;
    }
  }
  return false;
}

function isCatastrophicChmodMode(mode: string): 'world-writable' | 'permission-wipe' | null {
  const trimmed = mode.trim();
  if (!trimmed) return null;
  if (/^0*[0-7]{1,4}$/.test(trimmed)) {
    const oct = Number.parseInt(trimmed, 8);
    const u = (oct >> 6) & 7;
    const o = oct & 7;
    if ((u & 4) === 0 || (u & 1) === 0) return 'permission-wipe';
    if ((o & 2) !== 0) return 'world-writable';
    return null;
  }

  const clauses = trimmed.split(',');
  const granted: Record<'u' | 'g' | 'o', Set<'r' | 'w' | 'x'>> = {
    u: new Set(),
    g: new Set(),
    o: new Set(),
  };
  let wiped = false;

  for (const clause of clauses) {
    // POSIX chmod symbolic clauses accept both `permlist` (`[rwxXst]*`) and `permcopy` (`u` | `g` | `o`).
    const match = /^([augo]*)((?:[+=-](?:[ugo]|[rwxXst]*))+)$/.exec(clause);
    if (!match) return null;
    const who = match[1]!;
    const opsSpec = match[2]!;
    const affectsAll = who === '' || who.includes('a');
    const targets: Array<'u' | 'g' | 'o'> = affectsAll
      ? ['u', 'g', 'o']
      : (['u', 'g', 'o'] as const).filter((c) => who.includes(c));
    const affectsOwner = affectsAll || who.includes('u');

    const opMatches = [...opsSpec.matchAll(/([+=-])([ugo]|[rwxXst]*)/g)];
    if (opMatches.length === 0) return null;
    for (const opMatch of opMatches) {
      const op = opMatch[1]!;
      const perms = opMatch[2]!;
      if (perms === 'u' || perms === 'g' || perms === 'o') {
        const src = perms;
        if (op === '-') {
          if (affectsOwner && src === 'u') {
            wiped = true;
            granted.u.clear();
          }
        } else if (op === '=') {
          if (affectsOwner && src !== 'u') {
            // Copying `g` or `o` onto owner (`u=g`, `u=o`, `a=o`) strips owner `r`/`x` on restricted dirs.
            wiped = true;
          }
          for (const t of targets) {
            if (t === src) continue;
            granted[t].clear();
            for (const bit of granted[src]) granted[t].add(bit);
            if (t === 'o' && src === 'u') {
              // Owner typically holds `w` on `/`, `~`, and user dirs; `o=u` makes targets world-writable.
              granted.o.add('w');
            }
          }
        } else if (op === '+') {
          for (const t of targets) {
            for (const bit of granted[src]) granted[t].add(bit);
            if (t === 'o' && src === 'u') {
              granted.o.add('w');
            }
          }
        }
        continue;
      }
      const hasR = perms.includes('r');
      const hasW = perms.includes('w');
      const hasX = perms.includes('x') || perms.includes('X');
      if (op === '-') {
        for (const t of targets) {
          if (hasR) granted[t].delete('r');
          if (hasW) granted[t].delete('w');
          if (hasX) granted[t].delete('x');
        }
        if (affectsOwner && (hasR || hasX)) {
          wiped = true;
        }
      } else if (op === '=') {
        for (const t of targets) {
          granted[t].clear();
          if (hasR) granted[t].add('r');
          if (hasW) granted[t].add('w');
          if (hasX) granted[t].add('x');
        }
        if (affectsOwner && (!hasR || !hasX)) {
          wiped = true;
        }
      } else if (op === '+') {
        for (const t of targets) {
          if (hasR) granted[t].add('r');
          if (hasW) granted[t].add('w');
          if (hasX) granted[t].add('x');
        }
      }
    }
  }

  if (wiped) return 'permission-wipe';
  if (granted.o.has('w')) {
    return 'world-writable';
  }
  return null;
}

function isChmodReferenceFlag(tok: string): 'eq' | 'sep' | null {
  const m = matchLongOpt(tok, '--reference', 5);
  if (!m) return null;
  return m.hasEq ? 'eq' : 'sep';
}

export function hasCatastrophicChmod(command: string, defaultCwd = process.cwd()): string | undefined {
  if (!command.includes('chmod')) return undefined;
  const homeDir = process.env['HOME']?.trim() || homedir();
  for (const seg of commandsIn(command, 'chmod')) {
    if (!seg.includes('chmod')) continue;
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const chmodIdx = programAt(tokens, 'chmod');
    if (chmodIdx < 0) continue;
    let recursive = false;
    let hasReference = false;
    let afterDash = false;
    const positionals: string[] = [];
    const globFlagPosIndices: number[] = [];
    let globFlagHasEq = false;
    for (let i = chmodIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDash && tok === '--') { afterDash = true; continue; }
      const strippedEmpty = tok.replace(/^(?:''|"")+/, '');
      const tokHasGlob = !(strippedEmpty.startsWith("'") || strippedEmpty.startsWith('"')) && /[*?[]|[@+!*?]\(/.test(strippedEmpty);
      if (!afterDash && canDynamicWordBeFlag(tok, false, tokHasGlob ? tok : false)) {
        recursive = true;
        if (tok.includes('=')) globFlagHasEq = true;
        globFlagPosIndices.push(positionals.length);
        positionals.push(tok);
        continue;
      }
      if (!afterDash && tok.startsWith('--')) {
        if (matchesBoolLongOpt(tok, '--recursive', 5)) recursive = true;
        const refKind = isChmodReferenceFlag(tok);
        if (refKind) {
          hasReference = true;
          if (refKind === 'sep') i += 1;
        }
        continue;
      }
      if (!afterDash && tok.startsWith('-') && tok.length > 1) {
        if (
          !hasReference
          && positionals.length === 0
          && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
        ) {
          positionals.push(tok);
          continue;
        }
        if (tok.includes('R')) recursive = true;
        continue;
      }
      positionals.push(tok);
    }
    const checkRawChmodPos = (posList: readonly string[], isRef: boolean): string | undefined => {
      if (isRef && posList.length >= 1) {
        if (posList.some((t) => isCatastrophicRmTargetPath(withoutQuotesBehind(t), defaultCwd, homeDir))) {
          return 'giving the whole system or your home folder the rights of another file (chmod --reference)';
        }
      }
      if (!isRef && posList.length >= 2) {
        const modeKind = isCatastrophicChmodMode(posList[0]!);
        if (modeKind && posList.slice(1).some((t) => isCatastrophicRmTargetPath(withoutQuotesBehind(t), defaultCwd, homeDir))) {
          return modeKind === 'world-writable'
            ? 'letting every account of this computer change the whole system or your home folder (chmod)'
            : 'taking away the rights to the whole system or to your home folder (chmod)';
        }
      }
      return undefined;
    };
    if (recursive) {
      const directHit = checkRawChmodPos(positionals, hasReference);
      if (directHit) return directHit;
      if (globFlagPosIndices.length > 0) {
        const globSet = new Set(globFlagPosIndices);
        const withoutGlobs = positionals.filter((_, idx) => !globSet.has(idx));
        const strippedHit = checkRawChmodPos(withoutGlobs, hasReference)
          ?? (globFlagHasEq ? checkRawChmodPos(withoutGlobs, true) : undefined);
        if (strippedHit) return strippedHit;
      }
    }
  }
  return undefined;
}

/** `find` may not delete what is in them. */
const CATASTROPHIC_FIND_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/var', '/opt', '/root',
  '/System', '/Library', '/Applications', '/private/etc', '/private/var', '/dev', '/proc', '/sys',
]);

/** Words that are looked at as they stand: paths, options and wildcards, and what belongs to `find`. */
const SIMPLE_WORD_RE = /^(?:(?:~\/)?[\w@%+:.,=/ *?[\]-]*|\{\}|;|\(|\)|!)$/;
const FIND_ACTION_RE = /^-(?:delete|exec|execdir|ok|okdir)$/;
const GLOB_IN_FRONT_RE = /^[*?[]/;

/**
 * Whether a command whose words are known is clearly none of those that are never run, so that it doesn't have to be read as a whole:
 * it names neither root nor home nor a system folder nor a device, from wherever a path in it may start.
 */
export function namesNothingBig([first = '', ...args]: readonly string[], cwd: string): boolean {
  if (first.includes('mkfs') || !args.every((word) => SIMPLE_WORD_RE.test(word) && !word.includes('mkfs'))) return false;
  const homeDir = process.env['HOME']?.trim() || homedir();
  const words = args.flatMap((word) => word.split(' ')).map((word) => (word.startsWith('~/') ? `${homeDir}${word.slice(1)}` : word));
  // The same words come again and again: in a loop, or in a list that grows.
  const [rootOrHomeFrom, bigFrom] = [`root or home from ${cwd}`, `big from ${cwd}`];
  const isRootOrHome = (path: string): boolean =>
    !/^-[^/]*$/.test(path) && remembered(rootOrHomeFrom, path, () => isCatastrophicRmTargetPath(path, cwd, homeDir));
  const isSystemFolder = (path: string, from: string): boolean =>
    CATASTROPHIC_FIND_SYSTEM_DIRS.has(resolve(from, path)) || CATASTROPHIC_FIND_SYSTEM_DIRS.has(resolvePathFollowSymlinks(from, path));
  switch (first.slice(first.lastIndexOf('/') + 1).toLowerCase()) {
    case 'rm': return !words.some(isRootOrHome);
    case 'chmod': return !words.some((word) => word === UNKNOWN_WORD || /^-.*R|^--rec|^[*?[]/.test(word)) || !words.some(isRootOrHome);
    case 'tee': return !words.some((word) => isRawBlockDeviceTarget(word, cwd));
    case 'dd': return !words.some((word) => word.startsWith('of=') && isRawBlockDeviceTarget(word.slice(3), cwd));
    case 'find': {
      if (words.some((word) => GLOB_IN_FRONT_RE.test(word))) return false;
      const action = words.findIndex((word) => word === UNKNOWN_WORD || FIND_ACTION_RE.test(word));
      return action < 0 || !['.', ...words].some((word, i) =>
        isRootOrHome(word) || isSystemFolder(word, cwd) || /^\/.*[*?[]/.test(word) || (i > action + 1 && WHOLE_FOLDER_RE.test(word)));
    }
    default:
      return !isRootOrHome('.') && !isSystemFolder('.', cwd) && !words.some((word) => remembered(bigFrom, word, () =>
        [word, ...word.split(/[=:]/).slice(1)].some((part) =>
          /\.\.|[*?[]|\/dev(?!\/(?:null|std\w+|tty)$)/.test(part) || WHOLE_FOLDER_RE.test(part)
          || [cwd, '/', homeDir].some((from) => isCatastrophicRmTargetPath(part, from, homeDir) || isSystemFolder(part, from)))));
  }
}

/** `onlyAsWritten` as for `hasCatastrophicRmInPrograms`. */
export function hasCatastrophicSystemOpInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
  onlyAsWritten = false,
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  /** A device whose name is a variable that nothing sets. */
  const isUnnamedDevice = (target: string): boolean =>
    /^["']?\/dev\/["']?\$/.test(target) && expandShellAssignedVars(target, assignedMap, homeDir, defaultCwd).hasUnresolvedVar;
  for (const prog of eachOnce(programs)) {
    const p = prog.program;
    const cwd = prog.cwd || defaultCwd;
    // Check output redirections onto raw block devices (`> /dev/sda`, `>| /dev/sda`, `>> /dev/mmcblk0`, `&> /dev/nvme0n1`, `>& /dev/sda`, `{fd}> /dev/sda`)
    for (const r of prog.redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        const { value, built } = r.target;
        if (onlyAsWritten && built ? isUnnamedDevice(value) : isRawBlockDeviceTargetOrDynamic(value, built, cwd, homeDir, assignedMap)) {
          return 'writing straight onto a disk';
        }
      }
    }
    if (onlyAsWritten && (p === 'tee' || p === 'dd')) {
      const isOne = (arg: string): boolean => (p === 'tee' ? isUnnamedDevice(arg) : arg.startsWith('of=') && isUnnamedDevice(arg.slice(3)));
      if (prog.args.some((arg, i) => prog.words[i + 1]?.built && isOne(arg))) return `writing straight onto a disk (${p})`;
    }
    if (p === 'chmod') {
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd, onlyAsWritten);
      if (expanded.truncated) {
        return 'taking away the rights to the whole system or to your home folder (chmod)';
      }
      for (const combo of expanded.combos) {
        let recursive = false;
        let hasReference = false;
        let hasUnresolvedSplittablePreDash = false;
        const unresolvedPreDashArgIndices: number[] = [];
        const globFlagArgIndices: number[] = [];
        let globFlagHasEq = false;
        let afterDash = false;
        const positionals: Array<{ readonly value: string; readonly built: boolean; readonly argIdx: number }> = [];
        for (let idx = 0; idx < combo.length; idx += 1) {
          const item = combo[idx]!;
          const tok = item.value;
          const built = item.built;
          if (!afterDash && !item.unresolved && tok === '--') { afterDash = true; continue; }
          if (!afterDash && !item.unresolved && canDynamicWordBeFlag(tok, false, item.hasUnquotedGlob)) {
            recursive = true;
            if (tok.includes('=')) globFlagHasEq = true;
            globFlagArgIndices.push(item.argIdx);
            positionals.push({ value: tok, built, argIdx: item.argIdx });
            continue;
          }
          if (!afterDash && item.unresolved) {
            if (item.canSplit) hasUnresolvedSplittablePreDash = true;
            unresolvedPreDashArgIndices.push(item.argIdx);
            if (tok.startsWith('-') && tok.length > 1) {
              if (
                !hasReference
                && positionals.length === 0
                && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
              ) {
                positionals.push({ value: tok, built: true, argIdx: item.argIdx });
              } else {
                recursive = true;
              }
              continue;
            }
            positionals.push({ value: tok, built: true, argIdx: item.argIdx });
            continue;
          }
          if (!afterDash && tok.startsWith('--')) {
            if (matchesBoolLongOpt(tok, '--recursive', 5) || built) recursive = true;
            const refKind = isChmodReferenceFlag(tok);
            if (refKind) {
              hasReference = true;
              if (refKind === 'sep') idx += 1;
            }
            continue;
          }
          if (!afterDash && tok.startsWith('-') && tok.length > 1) {
            if (
              !hasReference
              && positionals.length === 0
              && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXstugo]+(?:,.*)?$/.test(tok))
            ) {
              positionals.push({ value: tok, built, argIdx: item.argIdx });
              continue;
            }
            if (tok.includes('R') || built) recursive = true;
            continue;
          }
          positionals.push({ value: tok, built, argIdx: item.argIdx });
        }
        if (hasUnresolvedSplittablePreDash) {
          return 'taking away the rights to the whole system or to your home folder (chmod)';
        }
        const checkChmodPositionals = (
          posList: ReadonlyArray<{ readonly value: string; readonly built: boolean; readonly argIdx: number }>,
          isRef: boolean,
        ): string | undefined => {
          if (isRef && posList.length >= 1) {
            if (
              posList.some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap, false))
            ) {
              return 'giving the whole system or your home folder the rights of another file (chmod --reference)';
            }
          }
          if (!isRef && posList.length >= 2) {
            const modeArg = posList[0]!;
            const modeKind = isCatastrophicChmodMode(modeArg.value);
            const modeIsDynamic = modeArg.built && (modeArg.value === SOME_WORD || modeArg.value === UNKNOWN_WORD || (() => {
              const modeExp = expandShellAssignedVars(modeArg.value, assignedMap, homeDir, cwd);
              return (
                modeExp.truncated
                || modeExp.hasOpaqueAssignedVar
                || modeExp.hasUnresolvedVar
                || modeExp.hasUnsupportedExpansion
                || modeExp.values.some((m) => m.includes('$') || m.includes('`') || isCatastrophicChmodMode(m) !== null)
              );
            })());
            if (
              (modeKind || modeIsDynamic)
              && posList.slice(1).some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap, false))
            ) {
              return modeKind === 'world-writable'
                ? 'letting every account of this computer change the whole system or your home folder (chmod)'
                : 'taking away the rights to the whole system or to your home folder (chmod)';
            }
          }
          return undefined;
        };
        if (recursive) {
          const hit = checkChmodPositionals(positionals, hasReference);
          if (hit) return hit;
          if (globFlagArgIndices.length > 0) {
            const globSet = new Set(globFlagArgIndices);
            const withoutGlobs = positionals.filter((pItem) => !globSet.has(pItem.argIdx));
            const strippedHit = checkChmodPositionals(withoutGlobs, hasReference)
              ?? (globFlagHasEq ? checkChmodPositionals(withoutGlobs, true) : undefined);
            if (strippedHit) return strippedHit;
          }
        } else if (unresolvedPreDashArgIndices.length > 0) {
          // Any unresolved pre-`--` token could expand to `-R`: check if removing it as `-R` leaves a catastrophic invocation.
          for (const dropIdx of unresolvedPreDashArgIndices) {
            const remaining = positionals.filter((pItem) => pItem.argIdx !== dropIdx);
            const hit = checkChmodPositionals(remaining, hasReference);
            if (hit) return hit;
          }
        }
      }
    }
    if (p === 'tee') {
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd, onlyAsWritten);
      if (expanded.truncated) {
        for (let ti = 0; ti < prog.args.length; ti += 1) {
          const rawArg = prog.args[ti]!;
          const rawBuilt = Boolean(prog.words[ti + 1]?.built);
          if (isRawBlockDeviceTargetOrDynamic(rawArg, rawBuilt, cwd, homeDir, assignedMap)) {
            return 'writing straight onto a disk (tee)';
          }
        }
      }
      for (const combo of expanded.combos) {
        let afterDash = false;
        for (const item of combo) {
          const tok = item.value;
          const built = item.built;
          if (!afterDash && !item.unresolved && tok === '--') { afterDash = true; continue; }
          if (!afterDash && !item.unresolved && tok.startsWith('-') && tok.length > 1) continue;
          if (isRawBlockDeviceTargetOrDynamic(tok, built, cwd, homeDir, assignedMap)) {
            return 'writing straight onto a disk (tee)';
          }
        }
      }
    }
    if (p === 'dd') {
      const isDevCwd = (() => {
        const norm = resolve(cwd);
        if (norm === '/dev' || norm.startsWith('/dev/')) return true;
        try {
          const real = realPathOf(norm);
          return real === '/dev' || real.startsWith('/dev/');
        } catch {
          return false;
        }
      })();
      const checkDdOperand = (tok: string, built: boolean, unresolved: boolean): boolean => {
        const ddExp = built ? expandShellAssignedVars(tok, assignedMap, homeDir, cwd) : undefined;
        const ddCands = ddExp ? [...new Set([tok, ...ddExp.values])] : [tok];
        for (const cand of ddCands) {
          if (cand.startsWith('of=')) {
            if (isRawBlockDeviceTargetOrDynamic(cand.slice(3), built, cwd, homeDir, assignedMap)) {
              return true;
            }
          }
        }
        if (built) {
          const isDynamicUnresolved =
            unresolved
            || Boolean(
              ddExp && (
                ddExp.truncated
                || ddExp.hasOpaqueAssignedVar
                || ddExp.hasUnresolvedVar
                || ddExp.hasUnsupportedExpansion
              ),
            )
            || tok.includes('$(')
            || tok.includes('`');
          if (isDynamicUnresolved) {
            if (isDevCwd || ddCands.some((c) => c.includes('/dev') || c.includes('of='))) {
              return true;
            }
          }
        }
        return false;
      };
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd, onlyAsWritten);
      if (expanded.truncated) {
        for (let di = 0; di < prog.args.length; di += 1) {
          if (checkDdOperand(prog.args[di]!, Boolean(prog.words[di + 1]?.built), true)) {
            return 'overwriting a disk (dd)';
          }
        }
      }
      for (const combo of expanded.combos) {
        for (const item of combo) {
          if (checkDdOperand(item.value, item.built, item.unresolved)) {
            return 'overwriting a disk (dd)';
          }
        }
      }
    }
    if (p === 'find') {
      const FIND_VALUE_PREDS = new Set([
        '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
        '-regex', '-iregex', '-printf', '-fprintf', '-fprint', '-fprint0', '-fls', '-type',
        '-xtype', '-perm', '-user', '-group', '-uid', '-gid', '-size', '-mtime', '-atime',
        '-ctime', '-mmin', '-amin', '-cmin', '-newer', '-anewer', '-cnewer', '-samefile',
        '-inum', '-links', '-maxdepth', '-mindepth', '-fstype', '-context', '-files0-from',
      ]);
      const FIND_DESTRUCTIVE_EXEC_PROGS = new Set(['rm', 'unlink', 'shred', 'srm', 'wipe', 'rmdir']);
      const FIND_EXEC_WRAPPERS = new Set([
        'sudo', 'doas', 'env', 'busybox', 'nohup', 'nice', 'ionice', 'timeout',
        'command', 'exec', 'time', 'stdbuf', 'setsid', 'chrt', 'taskset',
      ]);
      const FIND_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
        sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user']),
        doas: new Set(['-u', '-C']),
        env: new Set(['-u', '-C', '-S', '-a', '--unset', '--chdir', '--split-string', '--argv0']),
        nice: new Set(['-n', '--adjustment']),
        ionice: new Set(['-c', '-n', '-p', '-P', '-u', '-t', '--class', '--classdata']),
        timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
        stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
        taskset: new Set(['-c', '--cpu-list']),
        chrt: new Set(['-p']),
      };
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd, onlyAsWritten);
      if (expanded.truncated) {
        return 'deleting the files of the whole system, of a system folder or of your home folder (find)';
      }
      for (const combo of expanded.combos) {
        let fi = 0;
        while (fi < combo.length) {
          const item = combo[fi]!;
          const tok = item.value;
          if (item.unresolved) break;
          if (tok === '-H' || tok === '-L' || tok === '-P' || /^-O[0-3]?$/.test(tok)) {
            fi += 1;
            continue;
          }
          if (tok === '-D') {
            fi += 2;
            continue;
          }
          if (tok === '--') {
            fi += 1;
            break;
          }
          break;
        }
        const startPoints: Array<{ readonly value: string; readonly built: boolean }> = [];
        let hasDeleteAction = false;
        while (fi < combo.length) {
          const item = combo[fi]!;
          const tok = item.value;
          if (!item.unresolved && (tok.startsWith('-') || tok === '!' || tok === '(' || tok === ')' || tok === ',')) {
            break;
          }
          if (!item.unresolved && canDynamicWordBeFlag(tok, false, item.hasUnquotedGlob)) {
            break;
          }
          if (item.unresolved && item.canSplit) {
            // Unquoted unresolved expansion in find could split into startPoint + `-delete` / `-exec rm`
            hasDeleteAction = true;
            startPoints.push({ value: tok, built: true });
            fi += 1;
            continue;
          }
          if (item.unresolved && startPoints.length > 0) {
            // After an explicit start point (e.g. `find / "$F"`), an unresolved token could be `-delete` or `-exec`
            break;
          }
          startPoints.push({ value: tok, built: item.built });
          fi += 1;
        }
        if (startPoints.length === 0) {
          startPoints.push({ value: '.', built: false });
        }
        for (; !hasDeleteAction && fi < combo.length; fi += 1) {
          const item = combo[fi]!;
          const tok = item.value;
          if (item.unresolved || canDynamicWordBeFlag(tok, false, item.hasUnquotedGlob)) {
            hasDeleteAction = true;
            break;
          }
          if (tok === '-delete') {
            hasDeleteAction = true;
            break;
          }
          if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
            const execItems: ExpandedArgToken[] = [];
            while (fi + 1 < combo.length) {
              fi += 1;
              const execItem = combo[fi]!;
              if (
                !execItem.unresolved
                && (execItem.value === ';' || (execItem.value === '+' && execItems[execItems.length - 1]?.value === '{}'))
              ) {
                break;
              }
              execItems.push(execItem);
            }
            if (execItems.length > 0) {
              let headIdx = 0;
              while (headIdx < execItems.length) {
                if (execItems[headIdx]!.unresolved) {
                  hasDeleteAction = true;
                  break;
                }
                const cand = basename(execItems[headIdx]!.value).toLowerCase();
                if (!FIND_EXEC_WRAPPERS.has(cand)) break;
                headIdx += 1;
                const valFlags = FIND_WRAPPER_VALUE_FLAGS[cand];
                let sawTasksetCpuList = false;
                while (headIdx < execItems.length) {
                  const wItem = execItems[headIdx]!;
                  const wt = wItem.value;
                  if (wItem.unresolved || canDynamicWordBeFlag(wt, false, wItem.hasUnquotedGlob)) {
                    hasDeleteAction = true;
                    break;
                  }
                  if (wt === '--') {
                    headIdx += 1;
                    break;
                  }
                  if (cand === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(wt)) {
                    headIdx += 1;
                    continue;
                  }
                  if (wt.startsWith('-') && wt.length > 1) {
                    if (cand === 'taskset' && (wt === '-c' || wt === '--cpu-list' || wt.startsWith('-c') || wt.startsWith('--cpu-list='))) {
                      sawTasksetCpuList = true;
                    }
                    if (!wt.includes('=') && valFlags?.has(wt)) {
                      headIdx += headIdx + 1 < execItems.length ? 2 : 1;
                      continue;
                    }
                    // Handle clustered short flags ending with a valued flag (e.g. `nice -n`, `sudo -nu root`)
                    if (!wt.startsWith('--') && valFlags && wt.length > 2) {
                      const lastFlag = `-${wt[wt.length - 1]!}`;
                      let attached = false;
                      for (let k = 1; k < wt.length - 1; k += 1) {
                        if (valFlags.has(`-${wt[k]!}`)) { attached = true; break; }
                      }
                      if (!attached && valFlags.has(lastFlag) && headIdx + 1 < execItems.length) {
                        headIdx += 2;
                        continue;
                      }
                    }
                    headIdx += 1;
                    continue;
                  }
                  break;
                }
                if (hasDeleteAction) break;
                // Consume mandatory positional operands on wrappers like `timeout <duration>`, `taskset <mask>`, `chrt <prio>`
                if (cand === 'timeout' && headIdx < execItems.length) {
                  headIdx += 1;
                } else if (cand === 'taskset' && !sawTasksetCpuList && headIdx < execItems.length) {
                  headIdx += 1;
                } else if (cand === 'chrt' && headIdx < execItems.length && /^\d+$/.test(execItems[headIdx]!.value)) {
                  headIdx += 1;
                }
              }
              if (hasDeleteAction) break;
              const headItem = execItems[headIdx];
              if (headItem?.unresolved) {
                hasDeleteAction = true;
                break;
              }
              const execHead = basename(headItem?.value ?? '').toLowerCase();
              const execTokens = execItems.map((it) => it.value);
              if (
                FIND_DESTRUCTIVE_EXEC_PROGS.has(execHead)
                && (execTokens.some((t) => t.includes('{}')) || execItems.some((it) => it.unresolved))
              ) {
                hasDeleteAction = true;
                break;
              }
              if (
                (execHead === 'sh' || execHead === 'bash' || execHead === 'zsh' || execHead === 'dash')
                && (execTokens.some((t) => /\b(?:rm|unlink|shred|rmdir)\b/.test(t)) || execItems.some((it) => it.unresolved))
              ) {
                hasDeleteAction = true;
                break;
              }
            }
            continue;
          }
          if (FIND_VALUE_PREDS.has(tok)) {
            fi += 1;
          }
        }
        if (hasDeleteAction) {
          for (const sp of startPoints) {
            if (targetIsCatastrophicOrUnresolvableDynamic(sp.value, sp.built, cwd, homeDir, assignedMap)) {
              return 'deleting the files of the whole system, of a system folder or of your home folder (find)';
            }
            const cleaned = sp.value.trim().replace(/^["']|["']$/g, '');
            if (prog.cwdOpaque === true && !onlyAsWritten && WHOLE_FOLDER_RE.test(withoutUnknownValues(cleaned) ?? '.')) {
              return 'deleting all files of a folder that is only known when the command runs (find)';
            }
            const spExpanded = expandShellAssignedVars(cleaned, assignedMap, homeDir, cwd);
            for (const expVal of spExpanded.values) {
              const pattern = valuesOfPattern(expVal, cwd, homeDir, (beginning) =>
                [...CATASTROPHIC_FIND_SYSTEM_DIRS].some((dir) => withSlash(dir).startsWith(beginning)));
              if (
                pattern.isUnclear
                && (expVal.startsWith('/') || expVal.startsWith('{') || expVal.includes('..') || CATASTROPHIC_FIND_SYSTEM_DIRS.has(resolve(cwd)))
              ) {
                return 'deleting the files of the whole system, of a system folder or of your home folder (find)';
              }
              for (const variant of pattern.values) {
                const resolvedSp = normalizeCandidatePath(variant, cwd, homeDir) ?? resolve(cwd, variant);
                const normSp = resolvedSp.length > 1 ? resolvedSp.replace(/\/+$/, '') : resolvedSp;
                let realSp = normSp;
                try {
                  realSp = realPathOf(normSp);
                } catch {
                  // keep lexical path
                }
                const extglobHit = /[@+!*?]\(/.test(normSp) && (
                  normSp.startsWith('/')
                  && (
                    normSp.slice(0, /[@+!*?]\(/.exec(normSp)!.index).lastIndexOf('/') <= 0
                    || CATASTROPHIC_FIND_SYSTEM_DIRS.has(normSp.slice(0, normSp.slice(0, /[@+!*?]\(/.exec(normSp)!.index).lastIndexOf('/')))
                  )
                );
                if (
                  CATASTROPHIC_FIND_SYSTEM_DIRS.has(normSp)
                  || CATASTROPHIC_FIND_SYSTEM_DIRS.has(realSp)
                  || extglobHit
                  || (/[*?[]/.test(normSp) && [...CATASTROPHIC_FIND_SYSTEM_DIRS].some((dir) => shellGlobMatches(normSp, dir)))
                ) {
                  return 'deleting the files of the whole system, of a system folder or of your home folder (find)';
                }
              }
            }
          }
        }
      }
    }
  }
  return undefined;
}

const UNRECOVERABLE_REMOVERS: ReadonlySet<string> = new Set([
  'rm', 'unlink', 'shred', 'srm', 'wipe', 'wipefs', 'mkswap', 'blkdiscard',
]);
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
]);

function checkGitUnrecoverableArgs(args: readonly string[], argGlobFlags?: readonly GlobHint[]): string | undefined {
  let gi = 0;
  while (gi < args.length && (args[gi]!.startsWith('-') || canDynamicWordBeFlag(args[gi]!, false, argGlobFlags?.[gi]))) {
    const f = args[gi]!;
    if (f === '--') { gi += 1; break; }
    gi += GIT_GLOBAL_VALUE_OPTIONS.has(f) ? 2 : 1;
  }
  const sub = args[gi];
  const subArgs = args.slice(gi + 1);
  const subGlobFlags = argGlobFlags?.slice(gi + 1);
  const { optionArgs, pathArgs, hasDoubleDash } = splitGitSubcommandOptions(sub, subArgs);
  const hasGlobOpt = () => optionArgs.some((word, idx) => canDynamicWordBeFlag(word, false, subGlobFlags?.[idx]));
  const has = (...flags: string[]) => optionArgs.some((word) => flags.includes(word));
  const hasGitBoolOpt = (fullOpt: string, minPrefixLen: number): boolean =>
    optionArgs.some((word) => matchesBoolLongOpt(word, fullOpt, minPrefixLen));
  const shortFlag = (letter: string, stopBeforeChars?: ReadonlySet<string>) =>
    optionArgs.some((word) => {
      if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return false;
      for (let pos = 1; pos < word.length; pos += 1) {
        const ch = word[pos]!;
        if (ch === letter) return true;
        if (!/[A-Za-z0-9]/.test(ch) || stopBeforeChars?.has(ch)) return false;
      }
      return false;
    });

  if (sub === 'clean') {
    let dryRun = false;
    for (let i = 0; i < optionArgs.length; i += 1) {
      const word = optionArgs[i]!;
      const exclOpt = matchLongOpt(word, '--exclude', 3);
      if (word === '-e' || (exclOpt !== null && !exclOpt.hasEq)) { i += 1; continue; }
      if (exclOpt !== null) continue;
      if (matchesBoolLongOpt(word, '--no-dry-run', 6)) { dryRun = false; continue; }
      if (word === '-n' || matchesBoolLongOpt(word, '--dry-run', 3)) { dryRun = true; continue; }
      if (/^-[A-Za-z0-9]+$/.test(word)) {
        const eAt = word.indexOf('e');
        const flagsPart = eAt >= 0 ? word.slice(1, eAt) : word.slice(1);
        if (flagsPart.includes('n')) dryRun = true;
        if (eAt === word.length - 1) i += 1;
      }
    }
    if (!dryRun || hasGlobOpt()) {
      return 'unrecoverable untracked file deletion via "git clean"';
    }
  }
  if (sub === 'reset' && (hasGlobOpt() || hasGitBoolOpt('--hard', 3) || hasGitBoolOpt('--merge', 4) || hasGitBoolOpt('--keep', 3))) {
    return 'unrecoverable working-tree reset via "git reset"';
  }
  if (
    sub === 'checkout'
    && (
      hasGlobOpt()
      || hasDoubleDash
      || optionArgs.includes('.')
      || pathArgs.includes('.')
      || has('-f', '-B')
      || hasGitBoolOpt('--force', 3)
      || shortFlag('f', new Set(['b', 'B', 'U']))
      || shortFlag('B', new Set(['b', 'U']))
    )
  ) {
    return 'unrecoverable working-tree discard via "git checkout"';
  }
  if (sub === 'switch') {
    const switchStopBefore = new Set(['c']);
    const hasForceOrDiscard =
      hasGlobOpt()
      || has('-f', '-C', '--force')
      || hasGitBoolOpt('--discard-changes', 4)
      || optionArgs.some((word) => matchesLongOpt(word, '--force-create', 8))
      || shortFlag('f', new Set(['c', 'C']))
      || shortFlag('C', switchStopBefore);
    if (hasForceOrDiscard) {
      return 'unrecoverable working-tree or branch discard via "git switch"';
    }
  }
  if (sub === 'restore') {
    const restoreValLongSpecs: ReadonlyArray<readonly [string, number]> = [
      ['--source', 4],
      ['--conflict', 3],
      ['--unified', 3],
      ['--inter-hunk-context', 4],
      ['--pathspec-from-file', 13],
    ];
    let staged = false;
    let worktree: boolean | undefined;
    for (let i = 0; i < optionArgs.length; i += 1) {
      const word = optionArgs[i]!;
      if (word === '-s' || word === '-U') { i += 1; continue; }
      const matchedVal = restoreValLongSpecs.map(([full, min]) => matchLongOpt(word, full, min)).find((m) => m !== null);
      if (matchedVal) {
        if (!matchedVal.hasEq) i += 1;
        continue;
      }
      if (matchesBoolLongOpt(word, '--staged', 4) || word === '-S') { staged = true; continue; }
      if (matchesBoolLongOpt(word, '--no-staged', 7)) { staged = false; continue; }
      if (matchesBoolLongOpt(word, '--worktree', 3) || word === '-W') { worktree = true; continue; }
      if (matchesBoolLongOpt(word, '--no-worktree', 6)) { worktree = false; continue; }
      if (/^-[A-Za-z0-9]+$/.test(word)) {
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
    if (subArgs.length > 0 && (!stagedOnly || hasGlobOpt())) {
      return 'unrecoverable working-tree discard via "git restore"';
    }
  }
  if (
    sub === 'branch'
    && (
      hasGlobOpt()
      || shortFlag('D')
      || ((hasGitBoolOpt('--delete', 3) || shortFlag('d')) && (hasGitBoolOpt('--force', 6) || shortFlag('f')))
    )
  ) {
    return 'unrecoverable branch deletion via "git branch -D"';
  }
  if (sub === 'stash' && (optionArgs[0] === 'drop' || optionArgs[0] === 'clear')) {
    return `unrecoverable stash loss via "git stash ${optionArgs[0]}"`;
  }
  if (sub === 'worktree' && optionArgs[0] === 'remove' && (hasGlobOpt() || hasGitBoolOpt('--force', 3) || shortFlag('f'))) {
    return 'unrecoverable worktree removal via "git worktree remove --force"';
  }
  if (
    sub === 'push'
    && (
      hasGlobOpt()
      || has('-f', '-d')
      || hasGitBoolOpt('--force', 5)
      || hasGitBoolOpt('--mirror', 3)
      || hasGitBoolOpt('--delete', 4)
      || hasGitBoolOpt('--prune', 5)
      || optionArgs.some((a) => matchesLongOpt(a, '--force-with-lease', 9))
      || shortFlag('f', new Set(['o']))
      || shortFlag('d', new Set(['o']))
      || subArgs.some((a) => (a.startsWith('+') || a.startsWith(':')) && a.length > 1)
    )
  ) {
    return 'history-rewriting or deleting remote refs via "git push"';
  }
  return undefined;
}

/**
 * Deterministic AST unrecoverable-deletion rail:
 * flags destructive data/history-losing commands that cannot be reversed via git/trash,
 * requiring confirmation even in `just-vibes` (`max`) mode.
 */
export function detectUnrecoverableDeletion(
  programs: readonly WalkedProgram[],
  assignments: readonly string[] = [],
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = programs.length > 0 || assignments.length > 0
    ? buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env)
    : undefined;
  const writeState = createSameCommandWriteState();
  for (const prog of programs) {
    recordProgramWriteRedirects(prog, writeState, homeDir);
    const p = prog.program;
    const args = prog.args;
    if (UNRECOVERABLE_REMOVERS.has(p)) {
      if (p === 'rm' && args.length === 0) continue;
      return p === 'rm' ? 'permanent file deletion via "rm"' : `unrecoverable deletion via "${p}"`;
    }
    if (p.startsWith('mkfs')) {
      return `filesystem formatting via "${p}"`;
    }
    if (p === 'dd') {
      if (args.some((a) => a.startsWith('of='))) {
        return 'in-place overwrite via "dd of="';
      }
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        if (exp.combos.some((combo) => combo.some((it) => it.value.startsWith('of=')))) {
          return 'in-place overwrite via "dd of="';
        }
      }
    }
    if (p === 'truncate') {
      return 'in-place file truncation via "truncate"';
    }
    const argGlobFlags: readonly GlobHint[] = args.map((_, idx) => (prog.words[idx + 1]?.hasUnquotedGlob ? prog.words[idx + 1]!.raw : false));
    if (p === 'find') {
      const findHit = checkFindUnrecoverableArgs(args, argGlobFlags);
      if (findHit) return findHit;
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        if (exp.combos.some((combo) => checkFindUnrecoverableArgs(combo.map((it) => it.value), combo.map((it) => it.hasUnquotedGlob ?? false)) !== undefined)) {
          return 'permanent bulk deletion via "find -delete"';
        }
      }
    }
    if (p === 'git') {
      const directHit = checkGitUnrecoverableArgs(args, argGlobFlags);
      if (directHit) return directHit;
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        for (const combo of exp.combos) {
          const hit = checkGitUnrecoverableArgs(combo.map((it) => it.value), combo.map((it) => it.hasUnquotedGlob ?? false));
          if (hit) return hit;
        }
      }
    }
    if (p === 'docker' || p === 'podman' || p === 'nerdctl' || p === 'finch') {
      const directHit = checkContainerUnrecoverableArgs(p, args, argGlobFlags);
      if (directHit) return directHit;
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        for (const combo of exp.combos) {
          const hit = checkContainerUnrecoverableArgs(p, combo.map((it) => it.value), combo.map((it) => it.hasUnquotedGlob ?? false));
          if (hit) return hit;
        }
      }
    }
    if (UNRECOVERABLE_DB_CLIENTS.has(p)) {
      const exp = expandProgramArgCandidates(prog, assignedMap ?? new Map<string, readonly string[]>(), homeDir, prog.cwd || process.cwd());
      const dbHit = checkDbClientUnrecoverableExpanded(p, exp, {
        cwd: prog.cwd || process.cwd(), homeDir, writeState, cwdOpaque: prog.cwdOpaque,
        redirects: prog.redirects, hasPipedStdin: prog.hasPipedStdin,
      });
      if (dbHit) return dbHit;
    }
    recordProgramWritesForScriptCheck(prog, writeState, homeDir);
  }
  return undefined;
}

/**
 * Deterministic unrecoverable `file_ops` rail:
 * flags `{ op: 'delete', dry_run !== true }` and `{ op: 'move' | 'copy', overwrite: true }`
 * even in `just-vibes` mode.
 */
export function detectUnrecoverableFileOps(rawInput?: Readonly<Record<string, unknown>>): string | undefined {
  if (!rawInput) return undefined;
  const checkEntry = (op: unknown): string | undefined => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return undefined;
    const entry = op as Record<string, unknown>;
    const kind = entry['op'];
    if (kind === 'delete' && entry['dry_run'] !== true) {
      return 'a file_ops delete removes files with no undo record';
    }
    if ((kind === 'move' || kind === 'copy') && entry['overwrite'] === true) {
      return `a file_ops ${kind} with overwrite replaces the destination with no undo record`;
    }
    return undefined;
  };
  const inspect = (obj: Readonly<Record<string, unknown>>, depth: number): string | undefined => {
    if (depth > 3) return undefined;
    const ops = obj['file_ops'];
    if (Array.isArray(ops)) {
      for (const op of ops as unknown[]) {
        const hit = checkEntry(op);
        if (hit) return hit;
      }
    } else if (ops && typeof ops === 'object') {
      const hit = checkEntry(ops);
      if (hit) return hit;
    }
    for (const nestedKey of ['metadata', 'subject'] as const) {
      const nested = obj[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const hit = inspect(nested as Readonly<Record<string, unknown>>, depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return inspect(rawInput, 0);
}
