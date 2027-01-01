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
import { isTooBig } from './command-reasons.ts';
import { extractTokenPathCandidates } from './short-flag-paths.ts';
import {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  normalizeCandidatePath,
} from './product-reach.ts';
import { namesFor } from './shell-ast/brace-values.ts';
import { walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import { realPathOf } from './shell-ast/walk-paths.ts';
import type { PolicyRequest } from './policy-types.ts';
import { checkInlineCodeAgainstCustomNeverRun, extractInlineCodeForTool } from './inline-code-inspection.ts';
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
  // Fail closed when the matching program receives any dynamically-built argument (`X=push; git "$X"`, `xargs git`).
  if (prog.words.slice(1).some((w) => w.built)) {
    return true;
  }
  return false;
}

export function snippetMatchesCommandPrefix(snippet: string, prefix: string): boolean {
  const ruleTokens = prefix
    .trim()
    .split(/\s+/)
    .map((tok) => unquoteShellRuleWord(tok).toLowerCase())
    .filter(Boolean);
  if (ruleTokens.length === 0) return false;
  const ruleProg = basename(ruleTokens[0]!);
  const ruleArgs = ruleTokens.slice(1);
  const words = snippet
    .split(/[^A-Za-z0-9_./+:=@-]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
  for (let wi = 0; wi < words.length; wi += 1) {
    if (basename(words[wi]!) !== ruleProg) continue;
    let need = 0;
    for (let look = wi + 1; look < Math.min(words.length, wi + 1 + 12) && need < ruleArgs.length; look += 1) {
      if (words[look] === ruleArgs[need]) need += 1;
    }
    if (need === ruleArgs.length) {
      return true;
    }
  }
  return false;
}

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
  { commands, programs, codeSnippets }: { readonly commands: readonly string[]; readonly programs: readonly WalkedProgram[]; readonly codeSnippets: readonly string[] },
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
  if (codeSnippets.some((snippet) => snippetMatchesCommandPrefix(snippet, pattern))) return 'code';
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
  precomputed?: {
    readonly cmdCandidates?: readonly string[] | undefined;
    readonly candidateCwds?: readonly string[] | undefined;
  },
): T | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const normReqTool = req.toolName.trim().toLowerCase();
  let denyTargetPaths: readonly string[] | undefined;
  let denyCmdViews: {
    readonly rawCmdsCount: number;
    readonly candidates: readonly string[];
    readonly programs: readonly WalkedProgram[];
    readonly codeSnippets: readonly string[];
    readonly astUnread: string | undefined;
  } | undefined;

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

  const getDenyCommandViews = (): NonNullable<typeof denyCmdViews> => {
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
      const codeSnippets: string[] = [];
      const walkedByCwd: Array<{ readonly cwd: string; readonly programs: readonly WalkedProgram[] }> = [];
      let astUnread: string | undefined;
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
                if (info.code.trim()) codeSnippets.push(info.code);
              },
              onUnread: (reason) => {
                astUnread ??= reason;
              },
              onScriptTooLarge: (scriptPath) => {
                astUnread ??= isTooBig(scriptPath);
              },
              onTooDeep: (reason) => {
                astUnread ??= reason;
              },
            },
          );
          walkedByCwd.push({ cwd, programs: walked.programs });
          for (const p of walked.programs) programs.push(p);
        }
      }
      if (!astUnread) {
        astUnread = inspectSedProgramsForShellExec(walkedByCwd, homeDir, req.workspaceRoot);
      }
      denyCmdViews = {
        rawCmdsCount: rawCmds.length,
        candidates: [...candidatesSet],
        programs,
        codeSnippets,
        astUnread,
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
    if (rule.matchKey) continue;
    if (filterAction && rule.action !== filterAction) continue;
    const normRuleTool = rule.toolName.trim().toLowerCase();
    if (
      normRuleTool !== normReqTool && normRuleTool !== '*'
      && !(rule.packId !== undefined && rule.action !== 'allow' && fitsToolName(normRuleTool, normReqTool))
    ) continue;
    if (rule.scope === 'workspace' && !ruleMatchesRequestWorkspace(rule.workspaceRoot, rule.action)) continue;
    if (rule.scope === 'session' && rule.sessionId !== req.sessionId) continue;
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
        // For DENY/ASK rules, match across ALL extracted/expanded command candidates, walked AST programs,
        // embedded interpreter code snippets (`onCode`), and fail closed on opaque/unread dynamic evaluation.
        const { rawCmdsCount, candidates, programs, codeSnippets, astUnread } = getDenyCommandViews();
        if (rawCmdsCount === 0) continue;
        const matchedCandidate = candidates.some((c) => {
          const t = c.trim();
          return t === prefix || t.startsWith(`${prefix} `) || t.startsWith(`${prefix}\t`);
        });
        const matchedProgram = !matchedCandidate && programs.some((prog) => programMatchesDenyCommandPrefix(prog, prefix));
        const matchedEmbeddedCode =
          !matchedCandidate
          && !matchedProgram
          && codeSnippets.some((snippet) => snippetMatchesCommandPrefix(snippet, prefix));
        const matchedOpaque =
          rule.action !== 'warn'
          && !matchedCandidate
          && !matchedProgram
          && !matchedEmbeddedCode
          && (Boolean(astUnread) || candidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c)));
        if (!matchedCandidate && !matchedProgram && !matchedEmbeddedCode && !matchedOpaque) continue;
      }
    }
    if (rule.commandPattern) {
      const entry = { pattern: rule.commandPattern, re: patternAnywhere(rule.commandPattern) };
      if (rule.action === 'allow') {
        // What the whole command begins with is looked at above.
        const commands = [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)];
        if (!rule.commandPrefix || !commands.every((command) => entry.re.test(command))) continue;
      } else {
        const { rawCmdsCount, candidates, programs, codeSnippets, astUnread } = getDenyCommandViews();
        const code = extractInlineCodeForTool(req.toolName, req.rawInput);
        if (rawCmdsCount === 0 && code.length === 0) continue;
        const found = findPattern(entry, { commands: candidates, programs, codeSnippets })
          ?? (code.some((text) => checkInlineCodeAgainstCustomNeverRun(text, [{ ...entry, id: '', label: '' }]) !== undefined) ? 'code' : undefined);
        const canBe = typeof found === 'object'
          || (!found && (Boolean(astUnread) || candidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c))));
        if (canBe ? rule.action === 'warn' : !found) continue;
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
        const expandedPaths = getDenyTargetPaths();
        if (expandedPaths.length === 0) continue;
        const anyTouching = expandedPaths.some((p) => {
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
        });
        if (!anyTouching) continue;
      }
    }
    if (rule.scope === 'always') return rule;
    if (rule.scope === 'workspace' && ruleMatchesRequestWorkspace(rule.workspaceRoot, rule.action)) return rule;
    if (rule.scope === 'session' && rule.sessionId === req.sessionId) return rule;
  }
  return undefined;
}
