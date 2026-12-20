/**
 * Remembered permission-rule validation, workspace-root canonicalization, and rule matching.
 */

import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import type { ApprovalScope } from '@goodvibes/contracts';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  normalizeCandidatePath,
} from './product-reach.ts';
import { walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import type { PolicyRequest } from './policy-types.ts';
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

export function validateAllowPathPrefix(
  rawPrefix: string,
  ruleWorkspaceRoot: string | undefined,
  scope: ApprovalScope,
  homeDir: string,
): { readonly ok: true; readonly lexPrefix: string; readonly realPrefix: string } | { readonly ok: false } {
  const trimmed = rawPrefix.trim();
  if (!trimmed || /[*?[$`]/.test(trimmed)) return { ok: false };
  const isRelative = !isAbsolute(trimmed) && trimmed !== '~' && !trimmed.startsWith('~/') && !/^file:\/\//i.test(trimmed);
  if (isRelative) {
    if (!ruleWorkspaceRoot) return { ok: false };
  }
  const baseDir = ruleWorkspaceRoot ?? '/';
  const rawLex = normalizeCandidatePath(trimmed, baseDir, homeDir);
  if (!rawLex) return { ok: false };
  const lexPrefix = rawLex.length > 1 ? rawLex.replace(/\/+$/, '') : rawLex;
  let rawReal: string;
  try {
    rawReal = resolvePathThroughSymlinks(lexPrefix);
  } catch {
    return { ok: false };
  }
  const realPrefix = rawReal.length > 1 ? rawReal.replace(/\/+$/, '') : rawReal;
  const OVERBROAD_ROOTS = new Set([
    '/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/opt',
    '/tmp', '/private', '/private/tmp', '/private/etc', '/private/var',
    '/System', '/Library', '/Applications', '/Users', '/home', '/root', '/dev', '/proc', '/sys',
  ]);
  if (OVERBROAD_ROOTS.has(lexPrefix) || OVERBROAD_ROOTS.has(realPrefix)) {
    return { ok: false };
  }
  const normHome = homeDir.length > 1 ? homeDir.replace(/\/+$/, '') : homeDir;
  let realHome = normHome;
  try {
    const rh = resolvePathThroughSymlinks(normHome);
    realHome = rh.length > 1 ? rh.replace(/\/+$/, '') : rh;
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
    const wsLex = rawWs.length > 1 ? rawWs.replace(/\/+$/, '') : rawWs;
    let wsReal = wsLex;
    try {
      const wr = resolvePathThroughSymlinks(wsLex);
      wsReal = wr.length > 1 ? wr.replace(/\/+$/, '') : wr;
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

export function pathMatchesPrefix(candidate: string, prefix: string): boolean {
  if (prefix === '/') return candidate.startsWith('/');
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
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

export function canonicalizeWorkspaceRoot(ws: string): { readonly lex: string; readonly real: string } {
  const lex = resolve(ws);
  let real = lex;
  try {
    real = resolvePathThroughSymlinks(lex);
  } catch {
    // keep lexical path
  }
  return { lex, real };
}

export function workspaceRootsMatch(ruleWs: string | undefined, reqWs: string): boolean {
  if (!ruleWs || !ruleWs.trim()) return false;
  const a = canonicalizeWorkspaceRoot(ruleWs);
  const b = canonicalizeWorkspaceRoot(reqWs);
  return a.lex === b.lex || a.real === b.real;
}

export function matchRulesFromList<
  T extends {
    readonly scope: ApprovalScope;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly action: 'allow' | 'deny' | 'ask';
  },
>(
  rules: readonly T[],
  req: PolicyRequest,
  filterAction?: 'allow' | 'deny' | 'ask',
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

  const getDenyTargetPaths = (): readonly string[] => {
    if (denyTargetPaths === undefined) {
      const direct = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, req.rawInput);
      const rawCmds = [
        ...(req.command ? [req.command] : []),
        ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
      ]
        .map((c) => c.trim())
        .filter(Boolean);
      const cmdPaths = rawCmds.length > 0
        ? expandCommandPathsForSensitiveCheck(rawCmds, req.workspaceRoot, req.rawInput)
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
            { cwd, readScripts: true },
            {
              onCode: (info) => {
                if (info.code.trim()) codeSnippets.push(info.code);
              },
              onUnread: (reason) => {
                astUnread ??= reason;
              },
              onScriptTooLarge: (scriptPath) => {
                astUnread ??= `script too large to inspect: ${scriptPath}`;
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

  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const rule = rules[i]!;
    if (filterAction && rule.action !== filterAction) continue;
    const normRuleTool = rule.toolName.trim().toLowerCase();
    if (normRuleTool !== normReqTool && normRuleTool !== '*') continue;
    if (rule.scope === 'workspace' && !workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) continue;
    if (rule.scope === 'session' && rule.sessionId !== req.sessionId) continue;
    if (rule.action === 'allow') {
      if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req.rawInput)) continue;
      if (rule.scope === 'workspace' && rule.workspaceRoot) {
        const { lex: wsLex, real: wsReal } = canonicalizeWorkspaceRoot(rule.workspaceRoot);
        const rawExtracted = extractRawInputPaths(req.rawInput);
        const allWorkingDirsInside = rawExtracted.workingDirs.every((wd) => {
          const absWd = normalizeCandidatePath(wd, req.workspaceRoot, homeDir);
          if (!absWd) return false;
          let realWd: string;
          try {
            realWd = resolvePathThroughSymlinks(absWd);
          } catch {
            return false;
          }
          return (pathMatchesPrefix(absWd, wsLex) || pathMatchesPrefix(absWd, wsReal))
            && pathMatchesPrefix(realWd, wsReal);
        });
        if (!allWorkingDirsInside) continue;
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
        // and contain zero shell chaining/redirection/substitution metacharacters, POSIX quote obfuscation,
        // or unsafe exec/output flags on find/rg/git/go/cargo/npm/pnpm/yarn/bun.
        if (
          allRawCmds.length === 0
          || !allRawCmds.every(
            (c) =>
              (c === prefix || c.startsWith(`${prefix} `))
              && !SHELL_METACHAR_RE.test(c)
              && !/['"]/.test(c)
              && !hasUnsafeReadOnlyFlags(c),
          )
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
          !matchedCandidate
          && !matchedProgram
          && !matchedEmbeddedCode
          && (Boolean(astUnread) || candidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c)));
        if (!matchedCandidate && !matchedProgram && !matchedEmbeddedCode && !matchedOpaque) continue;
      }
    }
    if (rule.pathPrefix) {
      if (rule.action === 'allow') {
        const validated = validateAllowPathPrefix(rule.pathPrefix, rule.workspaceRoot, rule.scope, homeDir);
        if (!validated.ok) continue;
        const { lexPrefix, realPrefix: normPrefix } = validated;
        const rawExtracted = extractRawInputPaths(req.rawInput);
        const candidatePaths = [...(req.targetPaths ?? []), ...rawExtracted.paths];
        if (candidatePaths.length === 0) continue;
        const baseDirs = precomputed?.candidateCwds ?? resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs;
        // For ALLOW rules, EVERY candidate path (from targetPaths AND rawInput), resolved against EVERY candidate base dir,
        // must normalize cleanly AND reside inside lexPrefix (lexically) AND normPrefix (after symlink resolution).
        const allInside = candidatePaths.every((p) =>
          baseDirs.every((baseDir) => {
            const abs = normalizeCandidatePath(p, baseDir, homeDir);
            if (!abs) return false;
            let real: string;
            try {
              real = resolvePathThroughSymlinks(abs);
            } catch {
              return false;
            }
            return pathMatchesPrefix(abs, lexPrefix) && pathMatchesPrefix(real, normPrefix);
          }),
        );
        if (!allInside) continue;
      } else {
        const lexPrefix = normalizeCandidatePath(rule.pathPrefix, req.workspaceRoot, homeDir) ?? resolve(req.workspaceRoot, rule.pathPrefix);
        let normPrefix = lexPrefix;
        try {
          normPrefix = resolvePathThroughSymlinks(lexPrefix);
        } catch {
          // keep lexical path for deny rules
        }
        // For DENY rules, ANY touching path (from targetPaths OR rawInput, lexical OR realpath) triggers the deny
        const expandedPaths = getDenyTargetPaths();
        if (expandedPaths.length === 0) continue;
        const anyTouching = expandedPaths.some((p) => {
          const abs = isAbsolute(p) ? p : resolve(req.workspaceRoot, p);
          let real = abs;
          try {
            real = resolvePathThroughSymlinks(abs);
          } catch {
            // keep lexical path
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
    if (rule.scope === 'workspace' && workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) return rule;
    if (rule.scope === 'session' && rule.sessionId === req.sessionId) return rule;
  }
  return undefined;
}
