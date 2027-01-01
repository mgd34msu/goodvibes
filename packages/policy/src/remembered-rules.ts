/**
 * Remembered permission-rule validation, workspace-root canonicalization, and rule matching.
 */

import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { ApprovalScope } from '@goodvibes/contracts';
import {
  foldCase,
  isCaseInsensitivePlatform,
  isPathEqual,
  isWindowsStylePath,
  matchesForbiddenSystemPath,
  withSlashes,
} from '@goodvibes/sandbox';
import { commandsStartedBy } from './commands-in-code.ts';
import { placesInCode } from './places-in-code.ts';
import { extractTokenPathCandidates } from './short-flag-paths.ts';
import {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  normalizeCandidatePath,
} from './product-reach.ts';
import { namesFor } from './shell-ast/brace-values.ts';
import { walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import { LONGEST_SCRIPT, readScriptAsRun, realPathOf } from './shell-ast/walk-paths.ts';
import type { PolicyRequest } from './policy-types.ts';
import { extractInlineCodeForTool } from './inline-code-inspection.ts';
import { codeLanguageOf, hasWordsOf, namesNeverRun, withoutShownTexts } from './never-run-in-code.ts';
import { inputWithPaths } from './tool-input.ts';
import {
  expandCommandPathsForSensitiveCheck,
  expandShellCommandCandidates,
  expandTargetPathsWithRealpath,
  hasUnsafeReadOnlyFlags,
  inspectSedProgramsForShellExec,
  isSafeRememberedCommandPrefix,
  OPAQUE_DYNAMIC_EXEC_RE,
  resolveCandidateWorkingDirs,
  SHELL_METACHAR_RE,
  unquoteShellRuleWord,
} from './command-expansion.ts';
import { isLeftOut, movedByInput, wholeFoldersIn, type WholeFolder } from './whole-folders.ts';

/** Only in a path of Windows a backslash stands between two names. Elsewhere it is part of one. */
const inSlashes = (path: string): string => (isWindowsStylePath(path) ? path.replaceAll('\\', '/') : withSlashes(path));

function stripTrailingSlashes(p: string): string {
  if (p.length <= 1) return p;
  if (/^[a-zA-Z]:[\\/]+$/.test(p)) return `${p.slice(0, 2)}/`;
  return p.slice(0, inSlashes(p).replace(/\/+$/, '').length);
}

/** A path such as `src/`, which names a place only together with the folder it starts in. */
export function isRelativePath(path: string): boolean {
  const trimmed = path.trim();
  return !isAbsolute(trimmed)
    && !isWindowsStylePath(trimmed)
    && trimmed !== '~'
    && !trimmed.startsWith('~/')
    && !trimmed.startsWith('~\\')
    && !/^file:\/\//i.test(trimmed);
}

/**
 * The sign that keeps a path out of an allow rule. `[`, `$` and a backtick are part of a name where something of exactly that
 * name is there, as with `src/app/[slug]`; anywhere else the path may be meant as a pattern or a variable.
 */
export function signInTheWay(rawPrefix: string, ruleWorkspaceRoot: string | undefined, homeDir: string): string | undefined {
  const trimmed = rawPrefix.trim();
  const [wildcard] = /[*?]/.exec(trimmed) ?? [];
  if (wildcard !== undefined) return wildcard;
  // The home folder by its variable
  if (/^\$(?:HOME|\{HOME\})(?:\/|$)/.test(trimmed)) return '$';
  // The home folder of another account
  if (/^~[^/\\]/.test(trimmed)) return '~';
  if (!/[[$`]/.test(trimmed)) return undefined;
  const path = normalizeCandidatePath(trimmed, ruleWorkspaceRoot ?? '/', homeDir) ?? trimmed;
  const last = Math.max(path.lastIndexOf('['), path.lastIndexOf('$'), path.lastIndexOf('`'));
  const end = path.slice(last).search(/[\\/]/);
  return isThere(end < 0 ? path : path.slice(0, last + end)) ? undefined : path[last];
}

function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** With `isSaved` it was looked at when it was saved, and what is there by now doesn't matter. */
export function validateAllowPathPrefix(
  rawPrefix: string,
  ruleWorkspaceRoot: string | undefined,
  scope: ApprovalScope,
  homeDir: string,
  isSaved = false,
): { readonly ok: true; readonly lexPrefix: string; readonly realPrefix: string } | { readonly ok: false } {
  const trimmed = rawPrefix.trim();
  if (!trimmed || (isSaved ? /[*?]|^\$/.test(trimmed) : signInTheWay(trimmed, ruleWorkspaceRoot, homeDir) !== undefined)) return { ok: false };
  // Fail closed on Windows drive/system roots and UNC/device paths across all host platforms.
  if (matchesForbiddenSystemPath(trimmed, true)) return { ok: false };
  const isRelative = isRelativePath(trimmed);
  if (isRelative) {
    if (!ruleWorkspaceRoot) return { ok: false };
  }
  const baseDir = ruleWorkspaceRoot ?? '/';
  const rawLex = normalizeCandidatePath(trimmed, baseDir, homeDir);
  if (!rawLex) return { ok: false };
  const lexPrefix = stripTrailingSlashes(rawLex);
  let rawReal: string;
  try {
    rawReal = realPathOf(lexPrefix);
  } catch {
    return { ok: false };
  }
  const realPrefix = stripTrailingSlashes(rawReal);
  const OVERBROAD_ROOTS = new Set([
    '/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/opt',
    '/tmp', '/private', '/private/tmp', '/private/etc', '/private/var',
    '/System', '/Library', '/Applications', '/Users', '/home', '/root', '/dev', '/proc', '/sys',
  ]);
  if (
    OVERBROAD_ROOTS.has(lexPrefix)
    || OVERBROAD_ROOTS.has(realPrefix)
    || matchesForbiddenSystemPath(lexPrefix, true)
    || matchesForbiddenSystemPath(realPrefix, true)
  ) {
    return { ok: false };
  }
  const normHome = stripTrailingSlashes(homeDir);
  let realHome = normHome;
  try {
    const rh = realPathOf(normHome);
    realHome = stripTrailingSlashes(rh);
  } catch {
    // keep normHome
  }
  // Reject `$HOME`, `~`, or any ancestor of `$HOME` (`/`, `/home`, `/Users`)
  if (
    pathMatchesPrefix(normHome, lexPrefix)
    || pathMatchesPrefix(realHome, lexPrefix)
    || pathMatchesPrefix(normHome, realPrefix)
    || pathMatchesPrefix(realHome, realPrefix)
  ) {
    return { ok: false };
  }
  // Reject workspace-root itself (e.g. `.`) or an ancestor of `ruleWorkspaceRoot`
  if (ruleWorkspaceRoot) {
    const rawWs = resolve(ruleWorkspaceRoot);
    const wsLex = stripTrailingSlashes(rawWs);
    let wsReal = wsLex;
    try {
      const wr = realPathOf(wsLex);
      wsReal = stripTrailingSlashes(wr);
    } catch {
      // keep wsLex
    }
    if (
      pathMatchesPrefix(wsLex, lexPrefix)
      || pathMatchesPrefix(wsReal, lexPrefix)
      || pathMatchesPrefix(wsLex, realPrefix)
      || pathMatchesPrefix(wsReal, realPrefix)
    ) {
      return { ok: false };
    }
  } else if (scope === 'always' && isRelative) {
    return { ok: false };
  }
  return { ok: true, lexPrefix, realPrefix };
}

export function pathMatchesPrefix(
  candidate: string,
  prefix: string,
  caseInsensitive = isCaseInsensitivePlatform() || isWindowsStylePath(candidate) || isWindowsStylePath(prefix),
): boolean {
  let c = inSlashes(stripTrailingSlashes(candidate));
  let p = inSlashes(stripTrailingSlashes(prefix));
  if (caseInsensitive) {
    c = foldCase(c);
    p = foldCase(p);
  }
  if (p === '/') return c.startsWith('/');
  if (/^[a-zA-Z]:\/$/.test(p)) return c === p || c.startsWith(p);
  return c === p || c.startsWith(`${p}/`);
}

export function programMatchesDenyCommandPrefix(prog: WalkedProgram, prefix: string): boolean {
  const progText = prog.commandText.trim();
  if (progText === prefix || progText.startsWith(`${prefix} `) || progText.startsWith(`${prefix}\t`)) {
    return true;
  }
  const reconstructed = [prog.program, ...prog.args].join(' ');
  if (reconstructed === prefix || reconstructed.startsWith(`${prefix} `) || reconstructed.startsWith(`${prefix}\t`)) {
    return true;
  }
  const prefixTokens = prefix
    .split(/\s+/)
    .map((tok) => unquoteShellRuleWord(tok))
    .filter(Boolean);
  if (prefixTokens.length === 0) return false;
  const headBase = basename(prefixTokens[0]!).toLowerCase();
  if (prog.program.toLowerCase() !== headBase) return false;
  const prefixArgs = prefixTokens.slice(1).map((t) => t.toLowerCase());
  if (prefixArgs.length === 0) return true;
  // In-order subsequence matching across all arguments (catches interleaved global/subcommand flags such as
  // `docker --context default run`, `kubectl -n prod exec`, `npm --registry=... publish`,
  // `git push origin main --force`), matching `checkNeverRun`.
  let matchedIdx = 0;
  for (const arg of prog.args) {
    if (arg.toLowerCase() === prefixArgs[matchedIdx]) {
      matchedIdx += 1;
      if (matchedIdx === prefixArgs.length) {
        return true;
      }
    }
  }
  return false;
}

/** Whether an argument that is only known when the program runs can be the one that the rule is about: `X=push; git "$X"`, `xargs git`. */
function canBeWhatTheRuleNames({ program, args, words }: WalkedProgram, prefix: string): boolean {
  const [name = '', first] = prefix.split(/\s+/).map((word) => unquoteShellRuleWord(word).toLowerCase()).filter(Boolean);
  if (program.toLowerCase() !== basename(name) || !words.slice(1).some(({ built }) => built)) return false;
  if (first === undefined || first.startsWith('-')) return true;
  // What comes right after an option may be its value. The next one says what the program is to do.
  const at = args.findIndex((arg, i) => !arg.startsWith('-') && !/^-[^=]*$/.test(args[i - 1] ?? ''));
  return at < 0 || words[at + 1]?.built === true || args[at]!.toLowerCase() === first;
}

const COMMENT_LINES_RE = /^[^\S\n]*#.*$/gm;

/** The names and options in a text, without the signs around them. */
const namesIn = (text: string): string[] =>
  text.toLowerCase().replace(/["'\\]/g, '').split(/[^\p{L}\p{N}_.@+-]+/u).filter((name) => /[\p{L}\p{N}]/u.test(name));

/** Finds a pattern of a never-run entry or a policy pack: plain text in any place, upper or lower case. */
export function patternAnywhere(pattern: string): RegExp {
  return new RegExp(pattern.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

/**
 * Where such a pattern is in the commands of a call: as written, also with something between its words as in
 * `git -C repo push`, in code they run, or maybe, where what `program` gets is only known when it runs.
 */
export function findPattern(
  { pattern, re }: { readonly pattern: string; readonly re: RegExp },
  { commands, programs, codeTexts }: { readonly commands: readonly string[]; readonly programs: readonly WalkedProgram[]; readonly codeTexts: readonly string[] },
): 'written' | 'code' | { readonly program: string } | undefined {
  if (commands.some((command) => re.test(command))) return 'written';
  const [first, ...args] = pattern
    .trim()
    .split(/\s+/)
    .map((word) => unquoteShellRuleWord(word).toLowerCase())
    .filter(Boolean);
  if (first === undefined) return undefined;
  const name = basename(first);
  let open: string | undefined;
  for (const prog of programs) {
    if (prog.program.toLowerCase() !== name) continue;
    let found = 0;
    for (const arg of prog.args) if (arg.toLowerCase() === args[found]) found += 1;
    if (found === args.length) return 'written';
    // As in `X=push; git "$X"` and `xargs git`
    if (prog.words.slice(1).some(({ built }) => built)) open ??= prog.program;
  }
  if (codeTexts.some((text) => hasWordsOf(pattern, text))) return 'code';
  return open === undefined ? undefined : { program: open };
}

export function canonicalizeWorkspaceRoot(ws: string): { readonly lex: string; readonly real: string } {
  const lex = resolve(ws);
  let real = lex;
  try {
    real = realPathOf(lex);
  } catch {
    // keep lexical path
  }
  return { lex, real };
}

/** A path in the workspace, whose own folder may be reached through a link. */
function inRealWorkspace(path: string, workspaceRoot: string): string {
  const { lex, real } = canonicalizeWorkspaceRoot(workspaceRoot);
  return pathMatchesPrefix(path, lex) ? resolve(real, relative(lex, path)) : path;
}

/** A path of the call, and the place it stands for where the call runs on another computer and there is a link in it. */
export const placeOfPath = (req: PolicyRequest, path: string): string => req.placesThere?.get(path.trim()) ?? path;

/**
 * What an allowed path is where the call runs. The user's own rule for a folder there goes along with the link that folder
 * is. A kept answer is for the real file already.
 */
function prefixThere(
  { pathPrefix = '', workspaceRoot, covers }: { readonly pathPrefix?: string | undefined; readonly workspaceRoot?: string | undefined; readonly covers?: string | undefined },
  req: PolicyRequest,
  homeDir: string,
): string {
  if (!req.placesThere || covers !== undefined) return pathPrefix;
  const { lex, real } = canonicalizeWorkspaceRoot(workspaceRoot ?? req.workspaceRoot);
  const path = stripTrailingSlashes(normalizeCandidatePath(pathPrefix, real, homeDir) ?? pathPrefix);
  const root = [real, lex].find((one) => pathMatchesPrefix(path, one));
  const place = root === undefined ? undefined : req.placesThere.get(withSlashes(relative(root, path)));
  return root === undefined || place === undefined ? pathPrefix : resolve(root, place);
}

export function workspaceRootsMatch(ruleWs: string | undefined, reqWs: string): boolean {
  if (!ruleWs || !ruleWs.trim()) return false;
  const a = canonicalizeWorkspaceRoot(ruleWs);
  const b = canonicalizeWorkspaceRoot(reqWs);
  const ci = isCaseInsensitivePlatform() || isWindowsStylePath(a.lex) || isWindowsStylePath(b.lex);
  return isPathEqual(a.lex, b.lex, ci) || isPathEqual(a.real, b.real, ci);
}

function collectRequestWorkspaceRoots(req: PolicyRequest): readonly { readonly raw: string; readonly lex: string; readonly real: string }[] {
  const rawList = [req.workspaceRoot, ...(req.additionalWorkspaceRoots ?? [])];
  const seen = new Set<string>();
  const out: Array<{ readonly raw: string; readonly lex: string; readonly real: string }> = [];
  for (const raw of rawList) {
    if (!raw || !raw.trim()) continue;
    const c = canonicalizeWorkspaceRoot(raw);
    if (seen.has(c.real)) continue;
    seen.add(c.real);
    out.push({ raw, lex: c.lex, real: c.real });
  }
  return out;
}

function findOwningWorkspaceRoot(
  candidatePath: string,
  baseDir: string,
  homeDir: string,
  roots: readonly { readonly raw: string; readonly lex: string; readonly real: string }[],
): { readonly raw: string; readonly lex: string; readonly real: string } | null {
  const abs = normalizeCandidatePath(candidatePath, baseDir, homeDir);
  if (!abs) return null;
  let real = abs;
  try {
    real = realPathOf(abs);
  } catch {
    return null;
  }
  const sorted = [...roots].sort((a, b) => b.real.length - a.real.length);
  for (const root of sorted) {
    const lexIn = pathMatchesPrefix(abs, root.lex) || pathMatchesPrefix(abs, root.real);
    const realIn = pathMatchesPrefix(real, root.real);
    if (lexIn && realIn) {
      return root;
    }
  }
  return null;
}

interface CommandWorkspaceScopeTargets {
  readonly opaque: boolean;
  readonly cwds: readonly string[];
  readonly paths: readonly { readonly raw: string; readonly cwd: string }[];
}

function extractCommandPathsForWorkspaceScope(
  req: PolicyRequest,
  baseDir: string,
): CommandWorkspaceScopeTargets {
  const rawCmds = [
    ...(req.command ? [req.command] : []),
    ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
  ]
    .map((c) => c.trim())
    .filter(Boolean);
  if (rawCmds.length === 0) {
    return { opaque: false, cwds: [], paths: [] };
  }
  const cwds = new Set<string>();
  const paths: Array<{ readonly raw: string; readonly cwd: string }> = [];
  let opaque = false;

  for (const rawCmd of rawCmds) {
    if (/[`$]/.test(rawCmd) || rawCmd.includes('$(')) {
      opaque = true;
    }
    const walked = walkShellCommand(
      rawCmd,
      { cwd: baseDir, readScripts: false },
      {
        onUnread: () => {
          opaque = true;
        },
        onTooDeep: () => {
          opaque = true;
        },
      },
    );
    if (walked.programs.length === 0) {
      opaque = true;
    }
    for (const prog of walked.programs) {
      if (prog.cwdOpaque) {
        opaque = true;
      }
      const progCwd = prog.cwd || baseDir;
      cwds.add(progCwd);
      for (const word of prog.words) {
        if (word.built) {
          opaque = true;
        }
      }
      if (
        prog.rawProgram
        && (/[/\\~]/.test(prog.rawProgram) || prog.rawProgram.startsWith('.') || isWindowsStylePath(prog.rawProgram))
      ) {
        paths.push({ raw: prog.rawProgram, cwd: progCwd });
      }
      for (const arg of prog.args) {
        if (!arg) continue;
        if (/[`$]/.test(arg)) {
          opaque = true;
          continue;
        }
        const tokenCandidates = extractTokenPathCandidates(arg);
        const isShortFlagWithoutEq = arg.startsWith('-') && !arg.startsWith('--') && !arg.includes('=') && arg.length > 2;
        const candidates = isShortFlagWithoutEq && tokenCandidates.length === 0
          ? [arg.slice(2)]
          : tokenCandidates;
        for (const candidate of candidates) {
          if (!isShortFlagWithoutEq || /[/\\~]|^\.\.|^file:\/\//i.test(candidate) || isWindowsStylePath(candidate)) {
            paths.push({ raw: candidate, cwd: progCwd });
          } else {
            // Also inspect bare relative attached values (e.g. `grep -fsecret_link`, `grep -ifsecret_link`)
            // when the entry exists on disk (including live or dangling symlinks).
            try {
              lstatSync(resolve(progCwd, candidate));
              paths.push({ raw: candidate, cwd: progCwd });
            } catch {
              // Non-existent bare flag tail (e.g. `-la`, `-in`) is not an on-disk path/symlink
            }
          }
        }
      }
      for (const redir of prog.redirects) {
        if (redir.target.built || /[`$]/.test(redir.target.value)) {
          opaque = true;
          continue;
        }
        if (redir.target.value) {
          paths.push({ raw: redir.target.value, cwd: progCwd });
        }
      }
    }
  }
  return { opaque, cwds: [...cwds], paths };
}

/**
 * Resolve which workspace root(s) a request touches among `[req.workspaceRoot, ...additionalWorkspaceRoots]`.
 * - Returns `{ kind: 'single', root }` when every target path, working directory, and shell-command
 *   argument/redirection lives inside one repo root.
 * - Returns `{ kind: 'multi', roots }` when paths span multiple roots (blocking single-repo ALLOW bleed).
 * - Returns `{ kind: 'outside' }` when a path escapes all known roots or a shell command contains
 *   unresolvable dynamic expansions.
 */
export function resolveRequestWorkspaceScope(
  req: PolicyRequest,
  homeDir: string,
):
  | { readonly kind: 'single'; readonly root: string }
  | { readonly kind: 'multi'; readonly roots: readonly string[] }
  | { readonly kind: 'outside' } {
  const roots = collectRequestWorkspaceRoots(req);
  if (roots.length === 0) return { kind: 'outside' };
  const rawExtracted = extractRawInputPaths(inputWithPaths(req));
  const baseForRelative = rawExtracted.workingDirs[0]
    ? (normalizeCandidatePath(rawExtracted.workingDirs[0], req.workspaceRoot, homeDir) ?? req.workspaceRoot)
    : req.workspaceRoot;
  const cmdScope = extractCommandPathsForWorkspaceScope(req, baseForRelative);
  if (cmdScope.opaque) return { kind: 'outside' };

  const allPaths = [...rawExtracted.workingDirs, ...(req.targetPaths ?? []), ...rawExtracted.paths];
  if (allPaths.length === 0 && cmdScope.cwds.length === 0 && cmdScope.paths.length === 0) {
    return { kind: 'single', root: roots[0]!.real };
  }
  const matchedRoots = new Set<string>();
  for (const wd of [...rawExtracted.workingDirs, ...cmdScope.cwds]) {
    const owner = findOwningWorkspaceRoot(wd, req.workspaceRoot, homeDir, roots);
    if (!owner) return { kind: 'outside' };
    matchedRoots.add(owner.real);
  }
  for (const p of [...(req.targetPaths ?? []), ...rawExtracted.paths]) {
    const owner = findOwningWorkspaceRoot(p, baseForRelative, homeDir, roots);
    if (!owner) return { kind: 'outside' };
    matchedRoots.add(owner.real);
  }
  for (const p of cmdScope.paths) {
    const owner = findOwningWorkspaceRoot(p.raw, p.cwd, homeDir, roots);
    if (!owner) return { kind: 'outside' };
    matchedRoots.add(owner.real);
  }
  if (matchedRoots.size === 1) {
    return { kind: 'single', root: [...matchedRoots][0]! };
  }
  return { kind: 'multi', roots: [...matchedRoots] };
}

/** One command without anything a shell would work out: quoted text counts as plain when nothing in it is replaced. */
export function isPlainCommand(command: string): boolean {
  const unquoted = command.replace(/'[^']*'|"[^"$`\\]*"/g, '');
  return !/['"]/.test(unquoted) && !SHELL_METACHAR_RE.test(unquoted) && !hasUnsafeReadOnlyFlags(command.replace(/['"]/g, ''));
}

/** `*` stands for any text, also none. */
function fitsToolName(pattern: string, toolName: string): boolean {
  const [first = '', ...rest] = pattern.split('*');
  const last = rest.pop();
  if (last === undefined) return toolName === first;
  if (toolName.length < first.length + last.length || !toolName.startsWith(first) || !toolName.endsWith(last)) return false;
  let from = first.length;
  for (const part of rest) {
    const at = toolName.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return from <= toolName.length - last.length;
}

/** A rule for one chat counts for the agents that this chat starts as well. Every other rule counts in all chats. */
export const countsInChat = (
  { scope, sessionId }: { readonly scope: ApprovalScope; readonly sessionId?: string | undefined },
  req: PolicyRequest,
): boolean => scope !== 'session' || (sessionId !== undefined && (sessionId === req.sessionId || sessionId === req.userSessionId));

/** What is known of a request by the time a rule is looked for. */
export interface ReadOfRequest {
  readonly cmdCandidates?: readonly string[] | undefined;
  readonly candidateCwds?: readonly string[] | undefined;
  /** The full paths it deletes. */
  readonly deletes?: readonly string[] | undefined;
}

export interface FoundRule<T> {
  readonly rule: T;
  /**
   * `unsure`: a part of the command can't be read, and the words of the rule are in it. It may be what the rule is about, or not.
   * `around`: it deletes, moves or copies a folder with the one of the rule in it.
   */
  readonly as: 'named' | 'unsure' | 'around';
}

interface CodeSnippet {
  readonly code: string;
  readonly language: string;
}

/** What the commands of a call come to. */
interface CommandViews {
  readonly rawCmdsCount: number;
  readonly candidates: readonly string[];
  readonly programs: readonly WalkedProgram[];
  /** Code for another language in them. */
  readonly codeSnippets: readonly CodeSnippet[];
  /** The same without comments and what it only shows. */
  readonly codeTexts: () => readonly string[];
  readonly isUnread: boolean;
  readonly names: () => ReadonlySet<string>;
}

/** Whether what a rule is about may be in the part that can't be read. */
const canBeMeant = ({ isUnread, programs, names }: CommandViews, text: string): boolean =>
  (isUnread || programs.some((prog) => canBeWhatTheRuleNames(prog, text))) && namesIn(text).every((name) => names().has(name));

export function matchRulesFromList<
  T extends {
    /** Set for a rule of a policy pack. */
    readonly packId?: string | undefined;
    readonly scope: ApprovalScope;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly commandPattern?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly matchKey?: string | undefined;
    /** Set for an answer the user kept. */
    readonly covers?: string | undefined;
    readonly action: 'allow' | 'deny' | 'ask' | 'warn';
  },
>(
  rules: readonly T[],
  req: PolicyRequest,
  filterAction?: 'allow' | 'deny' | 'ask' | 'warn',
  precomputed?: ReadOfRequest,
): FoundRule<T> | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const normReqTool = req.toolName.trim().toLowerCase();
  let denyTargetPaths: readonly string[] | undefined;
  let wholeFolders: readonly WholeFolder[] | undefined;
  let takenByCode: { readonly named: readonly string[]; readonly whole: readonly WholeFolder[] } | undefined;
  let denyCmdViews: CommandViews | undefined;

  const pathsOfRule = ({ action, pathPrefix, workspaceRoot }: T): readonly string[] => {
    if (action === 'allow' || !pathPrefix) return [];
    const path = normalizeCandidatePath(pathPrefix, workspaceRoot ?? req.workspaceRoot, homeDir) ?? pathPrefix;
    try {
      return [path, realPathOf(path)];
    } catch {
      return [path];
    }
  };

  const getDenyTargetPaths = (): readonly string[] => {
    if (denyTargetPaths === undefined) {
      const direct = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, inputWithPaths(req));
      const rawCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
      ]
        .map((c) => c.trim())
        .filter(Boolean);
      const cmdPaths = rawCmds.length > 0
        ? expandCommandPathsForSensitiveCheck(rawCmds, req.workspaceRoot, req.rawInput, undefined, rules.flatMap(pathsOfRule))
        : [];
      denyTargetPaths = [...new Set([...direct, ...cmdPaths])];
    }
    return denyTargetPaths;
  };

  const getCommandsAndCwds = (): { readonly commands: readonly string[]; readonly cwds: readonly string[] } => ({
    commands: [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)].filter((c) => c.trim()),
    cwds: precomputed?.candidateCwds ?? resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs,
  });

  /** What code takes: in a command, in a script that it runs or in the input of a tool, and with the commands that the code starts. */
  const getTakenByCode = (): { readonly named: readonly string[]; readonly whole: readonly WholeFolder[] } => {
    if (takenByCode === undefined) {
      const { commands, cwds } = getCommandsAndCwds();
      const pieces: Array<{ readonly language: string; readonly code: string; readonly path?: string | undefined; readonly cwd: string }> =
        extractInlineCodeForTool(req.toolName, req.rawInput).map((code) => ({ language: codeLanguageOf(req), code, cwd: cwds[0] ?? req.workspaceRoot }));
      for (const command of commands) {
        for (const startsIn of cwds) {
          let cwd = startsIn;
          const add = (given: { readonly language: string; readonly code: string; readonly path?: string | undefined }): void => { pieces.push({ ...given, cwd }); };
          walkShellCommand(command, { cwd: startsIn, readScripts: true }, { onProgram: (prog) => { cwd = prog.cwd || startsIn; }, onCode: add, onStdinCode: add });
        }
      }
      const refused = rules.filter(({ action }) => action === 'deny').flatMap(pathsOfRule);
      const named: string[] = [];
      const whole: WholeFolder[] = [];
      for (const piece of pieces) {
        const places = placesInCode(piece, piece.cwd, homeDir);
        const started = commandsStartedBy(piece.code, piece.language, homeDir);
        named.push(...places.named, ...expandCommandPathsForSensitiveCheck(started, piece.cwd, undefined, undefined, refused));
        whole.push(...places.taken.map((path) => ({ path, leftOut: [] })), ...wholeFoldersIn(started, [piece.cwd], refused));
      }
      takenByCode = { named, whole };
    }
    return takenByCode;
  };

  const getWholeFolders = (): readonly WholeFolder[] => {
    if (wholeFolders === undefined) {
      const { commands, cwds } = getCommandsAndCwds();
      wholeFolders = [
        ...(precomputed?.deletes ?? []).filter((path) => isAbsolute(path)).map((path) => ({ path, leftOut: [] })),
        ...movedByInput(req.rawInput, cwds[0] ?? req.workspaceRoot),
        ...wholeFoldersIn(commands, cwds, rules.filter(({ action }) => action === 'deny').flatMap(pathsOfRule)),
        ...getTakenByCode().whole,
      ];
    }
    return wholeFolders;
  };

  const getDenyCommandViews = (): CommandViews => {
    if (denyCmdViews === undefined) {
      const rawCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
      ]
        .map((c) => c.trim())
        .filter(Boolean);
      const cwds = precomputed?.candidateCwds ?? resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs;
      const prefixes = rules.flatMap(({ action, commandPrefix, commandPattern }) => (
        action === 'allow' ? [] : [commandPrefix, commandPattern].filter((text): text is string => Boolean(text))
      ));
      const candidatesSet = new Set<string>(precomputed?.cmdCandidates ?? []);
      const programs: WalkedProgram[] = [];
      const codeSnippets: CodeSnippet[] = [];
      const walkedByCwd: Array<{ readonly cwd: string; readonly programs: readonly WalkedProgram[] }> = [];
      const scripts = new Set<string>();
      const givenCode: string[] = [];
      let isUnread = false;
      const noteUnread = (): void => { isUnread = true; };
      for (const rawCmd of rawCmds) {
        candidatesSet.add(rawCmd);
        if (!precomputed?.cmdCandidates) {
          for (const c of expandShellCommandCandidates(rawCmd, req.workspaceRoot, req.rawInput)) {
            candidatesSet.add(c);
          }
        }
        for (const cwd of cwds) {
          const walked = walkShellCommand(
            rawCmd,
            { cwd, readScripts: true, ...namesFor(rawCmd, prefixes) },
            {
              onCode: (info) => {
                if (info.code.trim()) codeSnippets.push(info);
              },
              onStdinCode: ({ code }) => givenCode.push(code),
              onScript: (path) => scripts.add(path),
              onUnread: noteUnread,
              onScriptTooLarge: noteUnread,
              onTooDeep: noteUnread,
            },
          );
          walkedByCwd.push({ cwd, programs: walked.programs });
          for (const p of walked.programs) programs.push(p);
        }
      }
      const candidates = [...candidatesSet];
      let names: ReadonlySet<string> | undefined;
      let codeTexts: readonly string[] | undefined;
      denyCmdViews = {
        rawCmdsCount: rawCmds.length,
        candidates,
        programs,
        codeSnippets,
        codeTexts: () => (codeTexts ??= codeSnippets.map(({ code, language }) => withoutShownTexts(code, language))),
        isUnread: isUnread
          || inspectSedProgramsForShellExec(walkedByCwd, homeDir, req.workspaceRoot) !== undefined
          || candidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c)),
        names: () => (names ??= new Set([
          ...candidates, ...codeSnippets.map(({ code }) => code), ...givenCode, ...programs.map(({ commandText }) => commandText),
          ...[...scripts].map((path) => readScriptAsRun(path, LONGEST_SCRIPT)?.toString() ?? ''),
        ].flatMap((text) => namesIn(text.replace(COMMENT_LINES_RE, ''))))),
      };
    }
    return denyCmdViews;
  };

  let knownScope: ReturnType<typeof resolveRequestWorkspaceScope> | undefined;
  const ruleMatchesRequestWorkspace = (ruleWs: string | undefined, action: T['action']): boolean => {
    if (!ruleWs || !ruleWs.trim()) return false;
    const requestWorkspaceScope = (knownScope ??= resolveRequestWorkspaceScope(req, homeDir));
    if (action === 'allow') {
      // Strict single-repo scoping: an ALLOW rule for Repo A NEVER authorizes actions targeting Repo B
      // or spanning multiple repos.
      return requestWorkspaceScope.kind === 'single' && workspaceRootsMatch(ruleWs, requestWorkspaceScope.root);
    }
    // For DENY/ASK rules, fail closed: match if the primary root OR any touched attached root matches.
    if (workspaceRootsMatch(ruleWs, req.workspaceRoot)) return true;
    if (requestWorkspaceScope.kind === 'single' && workspaceRootsMatch(ruleWs, requestWorkspaceScope.root)) return true;
    if (requestWorkspaceScope.kind === 'multi' && requestWorkspaceScope.roots.some((r) => workspaceRootsMatch(ruleWs, r))) return true;
    return false;
  };

  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const rule = rules[i]!;
    // Stands for exactly one thing and is compared as a whole, see approval-scope.ts.
    if (rule.matchKey || rule.scope === 'once') continue;
    if (filterAction && rule.action !== filterAction) continue;
    const normRuleTool = rule.toolName.trim().toLowerCase();
    if (
      normRuleTool !== normReqTool && normRuleTool !== '*'
      && !(rule.packId !== undefined && rule.action !== 'allow' && fitsToolName(normRuleTool, normReqTool))
    ) continue;
    if (rule.scope === 'workspace' && !ruleMatchesRequestWorkspace(rule.workspaceRoot, rule.action)) continue;
    if (!countsInChat(rule, req)) continue;
    if (rule.action === 'allow') {
      if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req)) continue;
      if (rule.scope === 'workspace' && rule.workspaceRoot) {
        const { lex: wsLex, real: wsReal } = canonicalizeWorkspaceRoot(rule.workspaceRoot);
        const rawExtracted = extractRawInputPaths(inputWithPaths(req));
        const baseForPaths = rawExtracted.workingDirs[0]
          ? (normalizeCandidatePath(rawExtracted.workingDirs[0], req.workspaceRoot, homeDir) ?? req.workspaceRoot)
          : req.workspaceRoot;
        const cmdScope = extractCommandPathsForWorkspaceScope(req, baseForPaths);
        if (cmdScope.opaque) continue;
        const allWorkingDirsInside = [...rawExtracted.workingDirs, ...cmdScope.cwds].every((wd) => {
          const absWd = normalizeCandidatePath(wd, req.workspaceRoot, homeDir);
          if (!absWd) return false;
          let realWd: string;
          try {
            realWd = realPathOf(absWd);
          } catch {
            return false;
          }
          return (pathMatchesPrefix(absWd, wsLex) || pathMatchesPrefix(absWd, wsReal))
            && pathMatchesPrefix(realWd, wsReal);
        });
        if (!allWorkingDirsInside) continue;
        const structuredTargetsInside = [...(req.targetPaths ?? []), ...rawExtracted.paths].every((tp) => {
          const absTp = normalizeCandidatePath(tp, baseForPaths, homeDir);
          if (!absTp) return false;
          let realTp: string;
          try {
            realTp = realPathOf(absTp);
          } catch {
            return false;
          }
          return (pathMatchesPrefix(absTp, wsLex) || pathMatchesPrefix(absTp, wsReal))
            && pathMatchesPrefix(realTp, wsReal);
        });
        if (!structuredTargetsInside) continue;
        const commandTargetsInside = cmdScope.paths.every((tp) => {
          const absTp = normalizeCandidatePath(tp.raw, tp.cwd, homeDir);
          if (!absTp) return false;
          let realTp: string;
          try {
            realTp = realPathOf(absTp);
          } catch {
            return false;
          }
          return (pathMatchesPrefix(absTp, wsLex) || pathMatchesPrefix(absTp, wsReal))
            && pathMatchesPrefix(realTp, wsReal);
        });
        if (!commandTargetsInside) continue;
      }
      const allowRawCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
      ]
        .map((c) => c.trim())
        .filter(Boolean);
      if ((req.riskClass === 'exec' || allowRawCmds.length > 0) && !rule.commandPrefix) {
        continue;
      }
      const riskLabel: string = req.riskClass;
      if (riskLabel === 'admin' || riskLabel === 'network') {
        continue;
      }
      // A `commandPrefix` allow rule only constrains shell command execution (`exec`);
      // never allow extraneous `command` properties in `rawInput` to hijack non-exec tools.
      if (rule.commandPrefix && req.riskClass !== 'exec') {
        continue;
      }
      if ((riskLabel === 'write' || riskLabel === 'delete') && !rule.pathPrefix) {
        continue;
      }
    }
    let as: FoundRule<T>['as'] = 'named';
    if (rule.commandPrefix) {
      const prefix = rule.commandPrefix.trim();
      if (rule.action === 'allow') {
        if (!isSafeRememberedCommandPrefix(prefix)) continue;
        const allRawCmds = [
          ...(req.command ? [req.command] : []),
          ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
        ]
          .map((c) => c.trim())
          .filter(Boolean);
        // For ALLOW rules, EVERY extracted command across req.command + rawInput must match the prefix
        // and contain zero shell chaining/redirection/substitution metacharacters outside quoted text,
        // or unsafe exec/output flags on find/rg/git/go/cargo/npm/pnpm/yarn/bun.
        if (
          allRawCmds.length === 0
          || !allRawCmds.every((c) => (c === prefix || c.startsWith(`${prefix} `)) && isPlainCommand(c))
        ) {
          continue;
        }
      } else {
        // For the other rules, match across ALL extracted/expanded command candidates, walked AST programs and
        // embedded interpreter code snippets (`onCode`). Where a part can't be read, it is enough that the words of the rule are there.
        const views = getDenyCommandViews();
        const { rawCmdsCount, candidates, programs, codeSnippets } = views;
        if (rawCmdsCount === 0) continue;
        const matchedCandidate = candidates.some((c) => {
          const t = c.trim();
          return t === prefix || t.startsWith(`${prefix} `) || t.startsWith(`${prefix}\t`);
        });
        const matchedProgram = !matchedCandidate && programs.some((prog) => programMatchesDenyCommandPrefix(prog, prefix));
        const matchedEmbeddedCode =
          !matchedCandidate
          && !matchedProgram
          && codeSnippets.some(({ code }) => hasWordsOf(prefix, code));
        if (!matchedCandidate && !matchedProgram && !matchedEmbeddedCode) {
          if (!canBeMeant(views, prefix)) continue;
          as = 'unsure';
        }
      }
    }
    if (rule.commandPattern) {
      const entry = { pattern: rule.commandPattern, re: patternAnywhere(rule.commandPattern) };
      if (rule.action === 'allow') {
        // What the whole command begins with is looked at above.
        const commands = [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)];
        if (!rule.commandPrefix || !commands.every((command) => entry.re.test(command))) continue;
      } else {
        const views = getDenyCommandViews();
        const code = extractInlineCodeForTool(req.toolName, req.rawInput);
        if (views.rawCmdsCount === 0 && code.length === 0) continue;
        const isFound = typeof findPattern(entry, { commands: views.candidates, programs: views.programs, codeTexts: views.codeTexts() }) === 'string'
          || code.some((text) => namesNeverRun(text, codeLanguageOf(req), [{ ...entry, id: '', label: '' }]) !== undefined);
        if (!isFound) {
          if (!canBeMeant(views, rule.commandPattern)) continue;
          as = 'unsure';
        }
      }
    }
    if (rule.pathPrefix) {
      if (rule.action === 'allow') {
        const validated = validateAllowPathPrefix(prefixThere(rule, req, homeDir), rule.workspaceRoot, rule.scope, homeDir, true);
        if (!validated.ok) continue;
        const { lexPrefix, realPrefix: normPrefix } = validated;
        // An answer the user kept is for the file with that real path, by whatever name: not for the one a link in its place
        // leads to by now.
        if (rule.covers !== undefined && !isPathEqual(normPrefix, inRealWorkspace(rule.pathPrefix, rule.workspaceRoot ?? req.workspaceRoot), isCaseInsensitivePlatform())) continue;
        const rawExtracted = extractRawInputPaths(inputWithPaths(req));
        const baseDirs = precomputed?.candidateCwds ?? resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs;
        const cmdScope = extractCommandPathsForWorkspaceScope(req, baseDirs[0] ?? req.workspaceRoot);
        if (cmdScope.opaque) continue;
        const candidatePaths = [
          ...(req.targetPaths ?? []),
          ...rawExtracted.paths,
          ...cmdScope.paths.map((p) => p.raw),
        ];
        if (candidatePaths.length === 0) continue;
        // For ALLOW rules, EVERY candidate path (from targetPaths AND rawInput), resolved against EVERY candidate base dir,
        // must normalize cleanly AND reside inside lexPrefix (lexically) AND normPrefix (after symlink resolution).
        const allInside = candidatePaths.every((p) =>
          baseDirs.every((baseDir) => {
            const abs = normalizeCandidatePath(placeOfPath(req, p), baseDir, homeDir);
            if (!abs) return false;
            let real: string;
            try {
              real = realPathOf(abs);
            } catch {
              return false;
            }
            return pathMatchesPrefix(abs, lexPrefix) && pathMatchesPrefix(real, normPrefix);
          }),
        );
        if (!allInside) continue;
      } else {
        const denyBaseDir = rule.workspaceRoot ?? req.workspaceRoot;
        const trimmedRulePrefix = rule.pathPrefix.trim();
        const ruleIsCrossPlatformWin = process.platform !== 'win32' && isWindowsStylePath(trimmedRulePrefix);
        const lexPrefix = ruleIsCrossPlatformWin
          ? trimmedRulePrefix
          : (normalizeCandidatePath(rule.pathPrefix, denyBaseDir, homeDir) ?? resolve(denyBaseDir, rule.pathPrefix));
        let normPrefix = lexPrefix;
        if (!ruleIsCrossPlatformWin) {
          try {
            normPrefix = realPathOf(lexPrefix);
          } catch {
            // keep lexical path for deny rules
          }
        }
        // For DENY rules, ANY touching path (from targetPaths OR rawInput, lexical OR realpath) triggers the deny
        const isTouching = (p: string): boolean => {
          const trimmedP = p.trim();
          const isWinCand = isWindowsStylePath(trimmedP);
          const abs = isAbsolute(trimmedP) || isWinCand ? trimmedP : resolve(req.workspaceRoot, trimmedP);
          let real = abs;
          if (process.platform === 'win32' || !isWinCand) {
            try {
              real = realPathOf(abs);
            } catch {
              // keep lexical path
            }
          }
          return (
            pathMatchesPrefix(abs, lexPrefix)
            || pathMatchesPrefix(abs, normPrefix)
            || pathMatchesPrefix(real, lexPrefix)
            || pathMatchesPrefix(real, normPrefix)
          );
        };
        // What deletes, moves or copies a folder around it does that to everything in there.
        if (!getDenyTargetPaths().some(isTouching) && !(rule.action === 'deny' && getTakenByCode().named.some(isTouching))) {
          if (
            rule.action !== 'deny'
            || !getWholeFolders().some((folder) => pathMatchesPrefix(normPrefix, folder.path) && !isLeftOut(normPrefix, folder))
          ) continue;
          as = 'around';
        }
      }
    }
    return { rule, as };
  }
  return undefined;
}
