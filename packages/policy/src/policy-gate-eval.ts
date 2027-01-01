/**
 * PolicyGate evaluation pipeline and never-run safety-rail verification.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, relative } from 'node:path';
import { notRunUnchecked, type ApprovalScope, type RiskClass } from '@goodvibes/contracts';
import { hasSeveralNames, isPathAtOrInside, otherNamesIn } from '@goodvibes/sandbox';
import { Aside, Kept, WasStopped } from './command-judging-thread.ts';
import { isTooBig, whyUnread } from './command-reasons.ts';
import { describeModelUnavailableReason, modelDecidesAlone } from './gate-reading.ts';
import { applyManagedPolicyToPermissionMode, type ManagedPolicy } from './managed-policy.ts';
import { OwnThread } from './never-run-thread.ts';
import {
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  reachesProductPastGate,
} from './product-reach.ts';
import { shellQuoteArgv } from './product-reach-paths.ts';
import { namesFor } from './shell-ast/brace-values.ts';
import { walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import { LongWalk } from './shell-ast/command-walk.ts';
import { allFoundOnDisk, foundOnDisk, isStillOnDisk, type OnDisk } from './shell-ast/disk-lookups.ts';
import { remembering, type Memory } from './shell-ast/judgment-cache.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { detectScriptLanguage, isOfTheSystem, LONGEST_SCRIPT, readScriptAsRun } from './shell-ast/walk-paths.ts';
import { forAnyArguments, withoutArguments, writtenOut, type CarriedOut, type ForAny, type Surroundings } from './shell-ast/shell-expansion.ts';
import { stripLldbShellOptions, WRAPPER_SPECS } from './shell-ast/wrapper-specs.ts';
import {
  neverRunAtAll,
  SEMANTIC_CACHE_MAX,
  SEMANTIC_CACHE_TTL_MS,
  type CompiledNeverRunPattern,
  type CompiledPolicyPackRule,
  type JevEvaluator,
  type PolicyDecision,
  type PolicyRequest,
  type RememberedRule,
  type RuleWarning,
} from './policy-types.ts';
import { inputWithPaths } from './tool-input.ts';
import { findDeletions, type Deletions } from './deletion-paths.ts';
import { plainCommand, plainRequest, theOneCommand, withFoldersWrittenOut } from './command-normalization.ts';
import {
  detectUnrecoverableDeletion,
  detectUnrecoverableFileOps,
  hasCatastrophicChmod,
  hasCatastrophicRm,
  hasCatastrophicRmInPrograms,
  hasCatastrophicSystemOpInPrograms,
  namesNothingBig,
} from './destructive-ops.ts';
import {
  BUILTIN_NEVER_RUN_PATTERNS,
  DESTRUCTIVE_COMMAND_PATTERNS,
  expandCommandPathsForSensitiveCheck,
  expandShellCommandCandidates,
  expandTargetPathsWithRealpath,
  findOpaqueCwdRelativeReason,
  inspectSedProgramsForShellExec,
  isSafeReadOnlyShellCommand,
  namesGitHook,
  OPAQUE_DYNAMIC_EXEC_RE,
  pathMatchesSensitivePattern,
  resolveCandidateWorkingDirs,
  unquoteShellRuleWord,
} from './command-expansion.ts';
import { withoutHarmlessCode } from './harmless-code.ts';
import type { FoundRule, ReadOfRequest } from './remembered-rules.ts';
import { detectRunByItselfMutation, RUN_BY_ITSELF_WRITER_PROGS } from './autorun-mutation.ts';
import { mayChangeGitHook } from './git-hook-changes.ts';
import { codeLanguageOf, extractInlineCodeForTool, inspectInlineCode } from './inline-code-inspection.ts';
import { hasWordsOf, namesNeverRun } from './never-run-in-code.ts';
import { isAboutText, withoutTextsOf } from './never-run-in-texts.ts';

export interface SemanticAllowCacheEntry {
  readonly decision: Extract<PolicyDecision, { action: 'allow' }>;
  readonly expiresAt: number;
}

export interface PolicyGateEvalContext {
  readonly customNeverRun: readonly CompiledNeverRunPattern[];
  readonly policyPackNeverRun: ReadonlyMap<string, readonly CompiledNeverRunPattern[]>;
  readonly managedPolicy: ManagedPolicy | undefined;
  readonly jev: JevEvaluator | undefined;
  /** The decision model that is set did not answer the last time it was asked. */
  readonly modelFailing: boolean;
  /** Why it did not answer; nothing when it did. */
  readonly setModelFailing: (reason: string | undefined) => void;
  readonly semanticAllowCache: Map<string, SemanticAllowCacheEntry>;
  readonly matchMemory: (
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny',
    precomputed?: ReadOfRequest,
  ) => FoundRule<RememberedRule> | undefined;
  readonly matchTool: (req: PolicyRequest, action: 'allow' | 'deny', scope?: ApprovalScope) => RememberedRule | undefined;
  readonly matchKept: (req: PolicyRequest, deletes: readonly string[], action: 'allow' | 'deny') => RememberedRule | undefined;
  readonly matchPolicyPackRules: (
    req: PolicyRequest,
    action: 'allow' | 'deny' | 'ask',
    precomputed?: ReadOfRequest,
  ) => FoundRule<CompiledPolicyPackRule> | undefined;
  readonly policyPackWarnings: (req: PolicyRequest) => readonly RuleWarning[];
}

/** Check whether a shell command violates built-in or owner never-run safety rails. Everything else stands still until that is done. */
export function checkNeverRunWithPatterns(...given: Parameters<typeof checkAsWritten>): string | undefined {
  try {
    const { builtIn, withValues, checkOwn } = checkAsWritten(...given);
    return builtIn ?? checkFound(withValues, readWithValues(withValues)) ?? checkOwn();
  } catch (err) {
    return notChecked(err);
  }
}

/** Why nothing is run when the check doesn't come to its end, whatever the reason and at every level. */
function notChecked(err: unknown): string {
  if (err instanceof WasStopped) return 'It was stopped before it was checked for what is never run.';
  return `This isn't run because checking it failed: ${err instanceof Error ? err.message : String(err)}`;
}

/** The same, but everything else goes on while a long command or script is read. `stop` ends that at once, and then the command isn't run. */
export async function checkNeverRunAside(stop: AbortSignal | undefined, ...given: Parameters<typeof checkAsWritten>): Promise<string | undefined> {
  const aside = new Aside(stop);
  try {
    return await checkNeverRun(aside, ...given);
  } catch (err) {
    return notChecked(err);
  } finally {
    aside.end();
  }
}

async function checkNeverRun(aside: Aside, ...given: Parameters<typeof checkAsWritten>): Promise<string | undefined> {
  const { builtIn, withValues, checkOwn } = await aside.run(() => checkAsWritten(...given));
  return builtIn ?? await checkWithValuesAside(withValues, aside) ?? await aside.run(checkOwn);
}

/** What can be said of a command as it is written, and the two checks that come after that. */
function checkAsWritten(
  customNeverRun: readonly CompiledNeverRunPattern[],
  policyPackNeverRun: ReadonlyMap<string, readonly CompiledNeverRunPattern[]>,
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
  plain = plainCommand(command, resolveCandidateWorkingDirs(workspaceRoot, rawInput).dirs.at(-1)),
  knownFolders?: KnownFolders,
  isOnAnotherMachine = false,
) {
  const read = readForNeverRun(plain, workspaceRoot, rawInput, knownFolders);
  const { builtIn, atWorst } = builtInNeverRun(plain, workspaceRoot, rawInput, knownFolders, read);
  const withValues: WithValues = {
    command,
    atWorst,
    // On another machine a command begins in the home folder.
    startsIn: isOnAnotherMachine ? [homeFolder()] : read.walkedByCwd.map(({ cwd }) => cwd),
    readsScripts: read.readScripts && !isOnAnotherMachine,
    isUnread: read.astUnread !== undefined,
    isOnAnotherMachine,
    knownFolders,
  };
  const checkOwn = (): string | undefined => {
    const own = [...customNeverRun, ...[...policyPackNeverRun.values()].flat()];
    if (own.length === 0) return undefined;
    const { names } = namesFor(command, own.map(({ pattern }) => pattern));
    const isAsWritten = plain === command && !knownFolders && !names;
    return checkOwnNeverRun(own, isAsWritten ? read : readForNeverRun(command, workspaceRoot, rawInput, undefined, names), command, workspaceRoot, rawInput);
  };
  return { builtIn, withValues, checkOwn };
}

/**
 * What a script only prints or looks for isn't something it does. So before it is refused, it is read like a typed command.
 * `atWorst` is what it could be, by the values that come into it.
 */
function builtInNeverRun(
  plain: string,
  workspaceRoot: string | undefined,
  rawInput: Readonly<Record<string, unknown>> | undefined,
  knownFolders: KnownFolders | undefined,
  read = readForNeverRun(plain, workspaceRoot, rawInput, knownFolders),
): { readonly builtIn?: string | undefined; readonly atWorst?: string | undefined } {
  if (!checkBuiltInNeverRun(read)) return {};
  const withoutCode = withoutHarmlessCode(plain);
  if (withoutCode !== plain) return builtInNeverRun(withoutCode, workspaceRoot, rawInput, knownFolders);
  const inPlainForm = readForNeverRun(plain, workspaceRoot, rawInput, knownFolders, undefined, true);
  const atWorst = checkBuiltInNeverRun(inPlainForm);
  return atWorst === undefined ? {} : { builtIn: checkBuiltInNeverRun(read, true) && checkBuiltInNeverRun(inPlainForm, true), atWorst };
}

const homeFolder = (): string => process.env['HOME']?.trim() || homedir();

type NeverRunReading = ReturnType<typeof readForNeverRun>;

function readForNeverRun(
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
  knownFolders?: KnownFolders,
  names?: readonly string[],
  scriptsInPlainForm = false,
) {
  const { dirs: candidateCwds, hasExplicitWorkingDir } = resolveCandidateWorkingDirs(workspaceRoot, rawInput);
  const readScripts = Boolean(workspaceRoot) || hasExplicitWorkingDir;
  const codeSnippets: Array<{ readonly code: string; readonly language: string; readonly path?: string | undefined; readonly cwd?: string | undefined }> = [];
  const allPrograms: WalkedProgram[] = [];
  let runsScripts = false;
  let by: WalkedProgram | undefined;
  const addCode = (info: (typeof codeSnippets)[number]): void => {
    if (info.code.trim() && !codeSnippets.some(({ code, cwd }) => code === info.code && cwd === by?.cwd)) codeSnippets.push({ ...info, cwd: by?.cwd });
  };
  let astUnread: string | undefined;
  /** The same without what was given to a program as code: that stands in `codeSnippets` and can be checked. */
  let notGiven: string | undefined;
  /** Of a very long list only those are there that say what all the others do as well. */
  let leftOut: string | undefined;
  const walkedByCwd: Array<{ readonly cwd: string; readonly programs: readonly WalkedProgram[]; readonly assignments: readonly string[] }> = [];

  for (const cwd of candidateCwds) {
    const walked = walkShellCommand(
      command,
      {
        cwd,
        readScripts,
        knownFolders,
        names,
        scriptsInPlainForm,
      },
      {
        onProgram: (prog) => {
          by = prog;
        },
        onCode: addCode,
        onStdinCode: addCode,
        onUnread: (reason, isGiven) => {
          astUnread ??= reason;
          if (!isGiven) notGiven ??= reason;
        },
        onLeftOut: (reason) => {
          leftOut ??= reason;
        },
        onScript: () => {
          runsScripts = true;
        },
        onScriptTooLarge: (scriptPath) => {
          astUnread ??= isTooBig(scriptPath);
          notGiven ??= isTooBig(scriptPath);
        },
        onTooDeep: (reason) => {
          astUnread ??= reason;
          notGiven ??= reason;
        },
      },
    );
    walkedByCwd.push({ cwd, programs: walked.programs, assignments: walked.assignments });
    for (const prog of walked.programs) allPrograms.push(prog);
  }

  const cmdCandidates = expandShellCommandCandidates(command, workspaceRoot, rawInput, scriptsInPlainForm);
  return { cmdCandidates, allPrograms, walkedByCwd, codeSnippets, astUnread, notGiven, leftOut, readScripts, runsScripts, scriptsInPlainForm };
}

/** With `onlyAsWritten` nothing is said of words that a value comes into. */
function checkBuiltInNeverRun(read: NeverRunReading, onlyAsWritten = false): string | undefined {
  const { cmdCandidates, allPrograms, walkedByCwd, astUnread, readScripts, scriptsInPlainForm } = read;
  if (cmdCandidates.length === 0 && allPrograms.length === 0) return undefined;
  for (const { cwd, programs, assignments } of walkedByCwd) {
    if (hasCatastrophicRmInPrograms(programs, cwd, assignments, onlyAsWritten) || cmdCandidates.some((c) => hasCatastrophicRm(c, cwd))) {
      return neverRunAtAll('deleting the whole system or your home folder');
    }
    const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(programs, cwd, assignments, onlyAsWritten);
    if (catastrophicSysOp) {
      return neverRunAtAll(catastrophicSysOp);
    }
    for (const candidate of cmdCandidates) {
      const chmodOp = hasCatastrophicChmod(candidate, cwd);
      if (chmodOp) {
        return neverRunAtAll(chmodOp);
      }
    }
  }
  // Defense-in-depth: when a wrapper aborted early on an unrecognized or abbreviated option
  // (e.g. `nice --10 sh -c 'cd / && rm -rf .'`, `env --ig sh -c ...`, `gdb --ex '!rm -rf /'`),
  // recover and walk trailing command operands / debugger shell hooks so built-in hard safety rails
  // still enforce hard `deny` even in default `yolo` mode.
  if (astUnread) {
    const WRAPPER_RECOVERY_PROGS = new Set([
      'nice', 'env', 'sudo', 'doas', 'timeout', 'ionice', 'chrt', 'taskset', 'stdbuf',
      'nohup', 'setsid', 'strace', 'ltrace', 'bwrap', 'proot', 'firejail', 'unshare',
      'nsenter', 'chroot', 'systemd-run', 'su', 'runuser', 'watch', 'flock', 'script',
      'time', 'command', 'builtin', 'exec', 'busybox', 'chronic', 'unbuffer', 'caffeinate',
      'watchexec', 'entr',
    ]);
    const GDB_RECOVERY_PROGS = new Set(['gdb', 'gdb-multiarch', 'rust-gdb', 'cgdb']);
    const recoveredWalks: string[] = [];
    let recoveryBudget = 16;
    const checkRecoveredCommand = (rawSubCmd: string, baseCwd: string): string | undefined => {
      const trimmedSub = rawSubCmd.trim();
      if (!trimmedSub || recoveryBudget <= 0 || recoveredWalks.includes(`${baseCwd}\0${trimmedSub}`)) {
        return undefined;
      }
      recoveredWalks.push(`${baseCwd}\0${trimmedSub}`);
      recoveryBudget -= 1;
      const subWalked = walkShellCommand(trimmedSub, { cwd: baseCwd, readScripts, scriptsInPlainForm });
      if (
        hasCatastrophicRmInPrograms(subWalked.programs, baseCwd, subWalked.assignments, onlyAsWritten)
        || hasCatastrophicRm(trimmedSub, baseCwd)
      ) {
        return neverRunAtAll('deleting the whole system or your home folder');
      }
      const subSysOp = hasCatastrophicSystemOpInPrograms(subWalked.programs, baseCwd, subWalked.assignments, onlyAsWritten);
      if (subSysOp) {
        return neverRunAtAll(subSysOp);
      }
      const subChmodOp = hasCatastrophicChmod(trimmedSub, baseCwd);
      if (subChmodOp) {
        return neverRunAtAll(subChmodOp);
      }
      for (const { test, label } of BUILTIN_NEVER_RUN_PATTERNS) {
        if (test(trimmedSub)) {
          return neverRunAtAll(label);
        }
      }
      return undefined;
    };
    for (const { cwd, programs } of walkedByCwd) {
      for (const prog of programs) {
        const pName = prog.program.toLowerCase();
        const progCwd = prog.cwd || cwd;
        if (GDB_RECOVERY_PROGS.has(pName)) {
          for (let i = 0; i < prog.args.length && recoveryBudget > 0; i += 1) {
            const a = prog.args[i]!;
            let expr: string | undefined;
            if (a.startsWith('-') && a !== '-' && a !== '--') {
              const gdbBody = a.startsWith('--') ? a.slice(2) : a.slice(1);
              const eq = gdbBody.indexOf('=');
              const optName = eq >= 0 ? gdbBody.slice(0, eq) : gdbBody;
              const isEvalOpt =
                optName === 'ex'
                || optName === 'iex'
                || (optName.length >= 2 && 'eval-command'.startsWith(optName))
                || (optName.length >= 6 && 'init-eval-command'.startsWith(optName));
              if (isEvalOpt) {
                if (eq >= 0) {
                  expr = gdbBody.slice(eq + 1);
                } else {
                  expr = prog.args[i + 1];
                  if (expr !== undefined) i += 1;
                }
              }
            }
            if (expr) {
              const trimmedExpr = expr.trim();
              let shellBody: string | undefined;
              if (trimmedExpr.startsWith('!')) {
                shellBody = trimmedExpr.slice(1);
              } else {
                const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmedExpr);
                const tok = (m?.[1] ?? '').toLowerCase();
                const restExpr = (m?.[2] ?? '').trim();
                if (tok.length >= 2 && tok.length <= 5 && 'shell'.startsWith(tok)) {
                  shellBody = restExpr;
                } else if (tok === '|' || (tok.length >= 3 && tok.length <= 4 && 'pipe'.startsWith(tok))) {
                  const customDelim = /^-d\s+(\S+)\s+([\s\S]+)$/.exec(restExpr);
                  if (customDelim) {
                    const idx = customDelim[2]!.indexOf(customDelim[1]!);
                    if (idx >= 0) shellBody = customDelim[2]!.slice(idx + customDelim[1]!.length).trim();
                  } else {
                    const barIdx = restExpr.indexOf('|');
                    if (barIdx >= 0) shellBody = restExpr.slice(barIdx + 1).trim();
                  }
                }
              }
              if (shellBody) {
                const hit = checkRecoveredCommand(shellBody, progCwd);
                if (hit) return hit;
              }
            }
          }
          continue;
        }
        if (pName === 'lldb') {
          for (let i = 0; i < prog.args.length && recoveryBudget > 0; i += 1) {
            const a = prog.args[i]!;
            let expr: string | undefined;
            if (
              a === '-o' || a === '--one-line'
              || a === '-O' || a === '--one-line-before-file'
              || a === '-k' || a === '--one-line-on-crash'
            ) {
              expr = prog.args[i + 1];
              if (expr !== undefined) i += 1;
            } else if (
              !a.startsWith('--')
              && a.length > 2
              && (a.startsWith('-o') || a.startsWith('-O') || a.startsWith('-k'))
            ) {
              expr = a.slice(2);
            } else if (a.startsWith('--one') && a.includes('=')) {
              expr = a.slice(a.indexOf('=') + 1);
            } else if (a.startsWith('--one') && !a.includes('=') && prog.args[i + 1] !== undefined) {
              expr = prog.args[i + 1];
              i += 1;
            }
            if (expr) {
              const trimmedExpr = expr.trim();
              let shellBody: string | undefined;
              if (trimmedExpr.startsWith('!')) {
                shellBody = trimmedExpr.slice(1);
              } else {
                const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmedExpr);
                const tok = (m?.[1] ?? '').toLowerCase();
                const restExpr = (m?.[2] ?? '').trim();
                if (tok.length >= 2 && 'shell'.startsWith(tok)) {
                  shellBody = stripLldbShellOptions(restExpr);
                } else if (tok.length >= 2 && 'platform'.startsWith(tok)) {
                  const sub = /^(\S+)(?:\s+([\s\S]*))?$/.exec(restExpr);
                  const subTok = (sub?.[1] ?? '').toLowerCase();
                  if (subTok.length >= 2 && 'shell'.startsWith(subTok)) {
                    shellBody = stripLldbShellOptions((sub?.[2] ?? '').trim());
                  }
                }
              }
              if (shellBody) {
                const hit = checkRecoveredCommand(shellBody, progCwd);
                if (hit) return hit;
              }
            }
          }
          continue;
        }
        if (!WRAPPER_RECOVERY_PROGS.has(pName)) continue;
        const wrapperCmdFlags = WRAPPER_SPECS[pName]?.commandFlags;
        if (wrapperCmdFlags && wrapperCmdFlags.size > 0) {
          for (let ci = 0; ci < prog.args.length && recoveryBudget > 0; ci += 1) {
            const a = prog.args[ci]!;
            if (a === '--') break;
            if (!a.startsWith('--')) continue;
            const eq = a.indexOf('=');
            const flagName = eq > 0 ? a.slice(0, eq) : a;
            if (flagName.length < 3) continue;
            let matchedCmdLong: string | undefined;
            for (const cf of wrapperCmdFlags) {
              if (cf.startsWith('--') && cf.startsWith(flagName)) {
                matchedCmdLong = cf;
                break;
              }
            }
            if (!matchedCmdLong) continue;
            const payload = eq > 0 ? a.slice(eq + 1) : prog.args[ci + 1];
            if (payload) {
              if (pName === 'env' && matchedCmdLong === '--split-string') {
                const remainingArgs = eq > 0 ? prog.args.slice(ci + 1) : prog.args.slice(ci + 2);
                const hitEnv = checkRecoveredCommand(shellQuoteArgv(['env', '-S', payload, ...remainingArgs]), progCwd);
                if (hitEnv) return hitEnv;
              }
              const hit = checkRecoveredCommand(payload, progCwd);
              if (hit) return hit;
            }
          }
        }
        let idx0 = 0;
        let prevUnknownOpt = false;
        while (idx0 < prog.args.length) {
          const a = prog.args[idx0]!;
          if (a === '--') {
            idx0 += 1;
            prevUnknownOpt = false;
            break;
          }
          if ((pName === 'env' || pName === 'sudo') && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
            idx0 += 1;
            prevUnknownOpt = false;
            continue;
          }
          if (!a.startsWith('-') || a === '-') break;
          prevUnknownOpt = !(pName === 'nice' && /^--?\d+$/.test(a)) && !a.includes('=');
          idx0 += 1;
        }
        if (idx0 < prog.args.length) {
          const hit0 = checkRecoveredCommand(shellQuoteArgv(prog.args.slice(idx0)), progCwd);
          if (hit0) return hit0;
          if (prevUnknownOpt && idx0 + 1 < prog.args.length) {
            const hit1 = checkRecoveredCommand(shellQuoteArgv(prog.args.slice(idx0 + 1)), progCwd);
            if (hit1) return hit1;
          }
        }
      }
    }
  }
  for (const { test, label } of BUILTIN_NEVER_RUN_PATTERNS) {
    if (cmdCandidates.some((c) => test(c))) {
      return neverRunAtAll(label);
    }
  }
  return undefined;
}

/** What an entry of the user counts in: the command without the texts that it doesn't run, and the code in it. */
interface CountingTexts {
  readonly candidates: readonly string[];
  readonly codes: readonly string[];
}

/** The entries the user or a policy pack added. */
function checkOwnNeverRun(
  own: readonly CompiledNeverRunPattern[],
  read: NeverRunReading,
  command: string,
  workspaceRoot: string | undefined,
  rawInput: Readonly<Record<string, unknown>> | undefined,
  /** What shells in it are given, as far as it is checked. A script can give itself to one again. */
  checked: Set<string> = new Set(),
): string | undefined {
  const { cmdCandidates, allPrograms, walkedByCwd, codeSnippets, leftOut, runsScripts } = read;
  let { notGiven: unread } = read;
  if (cmdCandidates.length === 0 && allPrograms.length === 0) return undefined;
  let without: CountingTexts | undefined;
  const withoutTexts = (): CountingTexts => {
    if (without === undefined) {
      const cwd = resolveCandidateWorkingDirs(workspaceRoot, rawInput).dirs.at(-1);
      const rest = withoutTextsOf(command, cwd, allPrograms, codeSnippets, runsScripts);
      without = rest === undefined
        ? { candidates: cmdCandidates, codes: codeSnippets.map(({ code }) => code) }
        : { candidates: [...expandShellCommandCandidates(rest.command, workspaceRoot, rawInput, true, true), ...rest.codes], codes: rest.codes };
    }
    return without;
  };
  for (const { re, pattern, label } of own) {
    if (cmdCandidates.some((c) => re.test(c)) && (isAboutText(pattern) || withoutTexts().candidates.some((c) => re.test(c)))) {
      return `Blocked by ${label}.`;
    }
    // AST program + in-order argument subsequence matching (catches `git -C repo push`, `X=push; git "$X"`, `echo push | xargs git`)
    const ruleTokens = pattern
      .trim()
      .split(/\s+/)
      .map((tok) => unquoteShellRuleWord(tok).toLowerCase())
      .filter(Boolean);
    if (ruleTokens.length > 0) {
      const ruleProg = basename(ruleTokens[0]!);
      const ruleArgs = ruleTokens.slice(1);
      for (const prog of allPrograms) {
        if (prog.program.toLowerCase() !== ruleProg) continue;
        if (ruleArgs.length === 0) {
          return `Blocked by ${label}.`;
        }
        // In-order arg subsequence check (skips interleaved flags like `git -C repo push`)
        let matchedIdx = 0;
        for (const arg of prog.args) {
          if (arg.toLowerCase() === ruleArgs[matchedIdx]) {
            matchedIdx += 1;
            if (matchedIdx === ruleArgs.length) {
              return `Blocked by ${label}.`;
            }
          }
        }
        // Fail closed if the matching program receives any dynamically-built argument (`X=push; git "$X"`, `xargs git`)
        if (prog.words.slice(1).some((w) => w.built)) {
          return `Blocked by ${label}: what "${prog.program}" gets here is only known when it runs.`;
        }
      }
      // Code for another language: `subprocess.run(["npm", "publish", "--access=public"])`
      if (codeSnippets.some(({ code }) => hasWordsOf(pattern, code)) && withoutTexts().codes.some((text) => hasWordsOf(pattern, text))) return `Blocked by ${label}: a script or code in this command names it.`;
    }
  }
  // Detect GNU sed/gsed shell execution (`e` / `s///e` / unreadable or same-command-modified `-f`) so piped/scripted sed cannot evade owner never-run rules.
  if (!unread) {
    const homeDir = process.env['HOME']?.trim() || homedir();
    unread = inspectSedProgramsForShellExec(walkedByCwd, homeDir, workspaceRoot);
  }
  // An entry without a number in it applies to all of the names in a long list or to none.
  if (own.some(({ pattern }) => /\d/.test(pattern))) unread ??= leftOut;
  // `unread` says it of the command itself. What stands in a word of it can go to another shell: `ssh server 'curl … | bash'`.
  const isOpaque = (text: string): boolean => OPAQUE_DYNAMIC_EXEC_RE.test(text);
  if (unread || (allPrograms.some(({ args }) => args.some(isOpaque)) && withoutTexts().candidates.some(isOpaque))) {
    return unread
      ? `Part of this command can't be checked against your never-run rules. ${unread}`
      : "Part of this command is only known when it runs, so it can't be checked against your never-run rules.";
  }
  // `bash <<'EOF'`: what a shell is given is a command like this one.
  for (const { code, language, cwd } of codeSnippets) {
    const given = cwd === undefined || walkedByCwd.some((walked) => walked.cwd === cwd) ? code : `cd ${shellQuoteArgv([cwd])}\n${code}`;
    if (language !== 'shell' || checked.has(given)) continue;
    checked.add(given);
    const refused = checkOwnNeverRun(own, readForNeverRun(given, workspaceRoot, rawInput), given, workspaceRoot, rawInput, checked);
    if (refused !== undefined) return refused;
  }
  return undefined;
}

/** The first of these asks the user about the purchase, and the others only carry it out. */
const PURCHASE_TOOLS: ReadonlySet<string> = new Set([
  'payments_window_open',
  'payments_window_fill_card',
  'payments_window_submit_order',
  'payments_window_bank_check',
]);

/** High without a decision model that answers. */
function runsLikeMax(modelUnavailableReason: string): PolicyDecision {
  return {
    action: 'allow',
    reason: modelUnavailableReason === 'unconfigured'
      ? 'No decision model is set, so this runs as at Max.'
      : 'The decision model did not answer, so this runs as at Max.',
    decidedBy: 'rule',
    modelUnavailableReason,
  };
}

const WHAT_IT_DOES: Readonly<Record<RiskClass, string>> = {
  read: 'it reads something',
  write: 'it changes something',
  exec: 'it runs a command or code',
  network: 'it goes to the internet',
  admin: 'it changes settings or access',
};

/**
 * A command that is checked for what it comes to: `C="rm -rf /"; $C` is refused as `rm -rf /` is, and so is what a shell carries out
 * before it comes to something that can't be read. Where a value isn't known, nothing changes. One that goes on for longer than
 * can be read is refused.
 */
interface WithValues {
  readonly command: string;
  /** What it could be by the values that come into it. It only counts where the command isn't read to its end. */
  readonly atWorst: string | undefined;
  readonly startsIn: readonly string[];
  readonly readsScripts: boolean;
  /** Something in it can't be read as it is written. */
  readonly isUnread: boolean;
  readonly isOnAnotherMachine: boolean;
  readonly knownFolders: KnownFolders | undefined;
}

/** What something depends on that was found out about a command, beside the command itself: while that stays the same, it holds. */
interface DependsOn {
  readonly variables: ReadonlyMap<string, string | undefined>;
  /** For each script what stands in it, as a short text for all of it. Nothing where there is none. */
  readonly scripts: ReadonlyMap<string, string | undefined>;
  readonly onDisk: OnDisk;
}

interface Reading extends CarriedOut, DependsOn {}

/** The same for what its scripts do whatever arguments they get. */
interface ReadingForAny extends DependsOn {
  readonly forAny: ForAny;
  /** Only names were taken out of the command for it, see `withAnyArguments`. */
  readonly onlyNames: boolean;
}

/** A check for the thread. */
export interface LongCheck {
  readonly command: Omit<WithValues, 'knownFolders'>;
  /** What `knownFolders` said, where there is one. */
  readonly folders: readonly [known: ReturnType<KnownFolders>] | undefined;
  /** What it came to the last time, if that is still right. */
  readonly before: Reading | undefined;
  /** What is known of the scripts for any arguments, if that is still right. */
  readonly forAny: ReadingForAny | undefined;
  /** All variables, as a text. */
  readonly env: string;
}

/** What came of checking what was found, and all that this hangs on: a text for what isn't on the disk, by `aboutFound`. */
interface Verdict {
  readonly about: string;
  readonly reason: string | undefined;
  readonly onDisk: OnDisk;
}

export interface LongCheckAnswer {
  readonly reason: string | undefined;
  /** Nothing when nobody can tell whether it still holds later. */
  readonly verdict: Verdict | undefined;
  readonly reading: Reading;
  /** Only where what was known for any arguments is of no use. */
  readonly forAny: ReadingForAny | undefined;
}

/** And what its scripts do whatever arguments they get, where it begins in these folders. */
export interface ForAnyCheck {
  readonly check: LongCheck;
  readonly folders: readonly string[];
  /** The key under which that is kept when only names are taken out of the command. */
  readonly keyForNames: string | undefined;
  readonly onlyNames: boolean;
}

export interface ForAnyAnswer {
  readonly forAny: ReadingForAny;
  /** Whether it holds with the arguments of the command that it was found out for. */
  readonly holds: boolean;
  readonly verdict: Verdict | undefined;
}

function valueFor({ isOnAnotherMachine, knownFolders }: WithValues, name: string): string | undefined {
  if (name === 'HOME' || isOnAnotherMachine) return name === 'HOME' ? homeFolder() : undefined;
  if (knownFolders && /^(?:TMPDIR|TEMP|TMP)$/.test(name)) return knownFolders()?.[name];
  // `toString` is there in every object, and no variable.
  return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
}

function scriptFor({ readsScripts }: WithValues, path: string): Buffer | undefined {
  const script = readsScripts ? readScriptAsRun(path, LONGEST_SCRIPT) : undefined;
  if (script === undefined) return undefined;
  const end = script.indexOf('\n');
  return detectScriptLanguage(path, script.toString('utf8', 0, end < 0 ? script.length : end)) === 'shell' ? script : undefined;
}

const asShortText = (script: Buffer | undefined): string | undefined =>
  (script === undefined ? undefined : createHash('sha256').update(script).digest('hex'));

interface Seen {
  readonly variables: Map<string, string | undefined>;
  readonly scripts: Map<string, string | undefined>;
}

const readWithValues = (command: WithValues, onWork?: (steps: number) => void, seen?: Seen, forAny?: Pick<ReadingForAny, 'forAny' | 'onlyNames'>): CarriedOut =>
  writtenOut(command.command, surroundingsOf(command, onWork, seen), command.isUnread, forAny?.forAny, forAny?.onlyNames);

/** With `seen` it is written down there what was asked for. */
function surroundingsOf(command: WithValues, onWork?: (steps: number) => void, seen?: Seen): Surroundings {
  return {
    startsIn: command.startsIn,
    variable: (name) => {
      const value = valueFor(command, name);
      seen?.variables.set(name, value);
      return value;
    },
    script: (path) => {
      const script = scriptFor(command, path);
      seen?.scripts.set(path, asShortText(script));
      onWork?.((script?.length ?? 0) / BYTES_READ_A_STEP);
      return script?.toString();
    },
    isHarmless: namesNothingBig,
    isOfTheSystem,
    onWork,
  };
}

async function isStillSo(command: WithValues, { variables, scripts, onDisk }: DependsOn, aside: Aside): Promise<boolean> {
  await aside.pause();
  if (![...variables].every(([name, value]) => valueFor(command, name) === value) || !isStillOnDisk(onDisk)) return false;
  for (const [path, script] of scripts) {
    await aside.pause();
    if (asShortText(scriptFor(command, path)) !== script) return false;
  }
  return true;
}

/** So many steps take some ten milliseconds. What needs more is done in a thread, which takes longer than that to start. */
const MOST_STEPS_HERE = 2_500;
/** Some steps take far longer than others, and all of them do on a busy computer. */
const MOST_MS_HERE = 35;
/** To check what was found takes about as long for so many characters as one step does. */
const CHARS_CHECKED_A_STEP = 1;
/** And so does it to make a text of so many bytes when they are no text, as in the image that a computer starts from. */
const BYTES_READ_A_STEP = 1_000;

class TakesLong extends Error {}

const readings = new Kept<Reading>();
/** By the command without the arguments of its scripts. */
const readingsForAny = new Kept<ReadingForAny>();
/** The commands without the names among those arguments where the other arguments make a difference. */
const differByOthers = new Kept<true>();
const verdicts = new Kept<Verdict>();

function keepVerdict(verdict: Verdict | undefined): void {
  if (verdict) verdicts.set(verdict.about, verdict);
}

/** Of these it is still to be found out what they do for any arguments, by the key under which that is kept. */
const openForAny = new Map<string, ForAnyCheck>();
/** What comes beyond that is found out when it is started again. */
const MOST_OPEN = 4;

/** Finds that out for one after the other beside everything else, so that nobody waits for it. */
async function findForAny(key: string, about: ForAnyCheck): Promise<void> {
  const isUnderWay = openForAny.size > 0;
  if (openForAny.has(key) || openForAny.size >= MOST_OPEN) return;
  openForAny.set(key, about);
  if (isUnderWay) return;
  for (const [each, next] of openForAny) {
    let thread: OwnThread | undefined;
    try {
      thread = new OwnThread(undefined, true);
      const found = await thread.ask('forAny', next);
      if (found) readingsForAny.set(each, found.forAny);
      keepVerdict(found?.verdict);
      if (found?.holds === false) findForNames(each, next);
    } catch {
      // Then it is read each time with the arguments that it gets, which is no less right.
    } finally {
      thread?.end();
      openForAny.delete(each);
    }
  }
}

/** Where it doesn't hold with the other arguments it is found out with only the names taken out, if there are any. */
function findForNames(key: string, about: ForAnyCheck): void {
  const { keyForNames, onlyNames } = about;
  if (onlyNames || keyForNames === undefined || keyForNames === key) return;
  differByOthers.set(keyForNames, true);
  if (!readingsForAny.get(keyForNames)) void findForAny(keyForNames, { ...about, onlyNames: true });
}

const allVariables = (): string => JSON.stringify(process.env);

/** All that the check of what was found hangs on beside the disk, as a short text. */
const aboutFound = ({ command, atWorst, knownFolders }: WithValues, { found, isWhole, areScriptsWhole }: CarriedOut, env: string): string =>
  createHash('sha256').update(JSON.stringify([found, isWhole, areScriptsWhole, atWorst, canDelete(command), knownFolders && [knownFolders()], env])).digest('hex');

async function checkWithValuesAside(command: WithValues, aside: Aside): Promise<string | undefined> {
  const { knownFolders, ...others } = command;
  const key = JSON.stringify(others);
  const last = readings.get(key);
  const before = last && await isStillSo(command, last, aside) ? last : undefined;
  const keyWithout = (onlyNames: boolean): string | undefined => {
    const bare = before || !command.readsScripts ? undefined : withoutArguments(command.command, valueFor(command, 'HOME'), onlyNames);
    return bare === undefined ? undefined : JSON.stringify({ ...others, command: bare, atWorst: undefined });
  };
  const keyForNames = keyWithout(true);
  const onlyNames = keyForNames !== undefined && differByOthers.get(keyForNames) === true;
  const keyForAny = onlyNames ? keyForNames : keyWithout(false);
  const lastForAny = readingsForAny.get(keyForAny ?? '');
  const forAny = lastForAny && await isStillSo(command, lastForAny, aside) ? lastForAny : undefined;
  const helps = forAny !== undefined && isOfUse(forAny.forAny);
  await aside.pause();
  let left = MOST_STEPS_HERE;
  const from = performance.now();
  const onWork = (steps: number): void => {
    left -= steps;
    if (left < 0 || performance.now() - from > MOST_MS_HERE) throw new TakesLong();
  };
  // Where its programs took long already, so will this.
  if (before || helps || !aside.isLong) {
    try {
      return aside.hurry(() => {
        const read = before ?? readWithValues(command, onWork, undefined, forAny);
        const last = before || helps ? verdicts.get(aboutFound(command, read, allVariables())) : undefined;
        const reason = last && isStillOnDisk(last.onDisk) ? last.reason : checkFound(command, read, onWork);
        // That can be because of what it does with other arguments.
        if (reason !== undefined && helps) throw new TakesLong();
        return reason;
      });
    } catch (err) {
      if (!(err instanceof TakesLong || err instanceof LongWalk)) throw err;
    }
  }
  const about: LongCheck = { command: others, folders: knownFolders && [knownFolders()], before, forAny, env: allVariables() };
  const answer = await aside.ask('values', about);
  readings.set(key, answer.reading);
  keepVerdict(answer.verdict);
  const nowForAny = answer.forAny ?? forAny;
  if (keyForAny === undefined) return answer.reason;
  if (nowForAny) readingsForAny.set(keyForAny, nowForAny);
  if (answer.reading.openForAny.length > 0) {
    const open: ForAnyCheck = { check: about, folders: answer.reading.openForAny, keyForNames, onlyNames };
    if (nowForAny) findForNames(keyForAny, open);
    else void findForAny(keyForAny, open);
  }
  return answer.reason;
}

/** What the thread does. */
export function readToItsEnd({ command: others, folders, before, forAny: known, env }: LongCheck, memory: Memory): LongCheckAnswer {
  const command: WithValues = { ...others, knownFolders: folders && (() => folders[0]) };
  return remembering(() => {
    if (before) {
      const reason = checkFound(command, before);
      return { reading: before, reason, verdict: verdictOn(command, before, reason, env, memory), forAny: undefined };
    }
    const seen: Seen = { variables: new Map(known?.variables), scripts: new Map(known?.scripts) };
    const dependsOn = (): DependsOn => ({
      ...seen,
      onDisk: [...new Map([...known?.onDisk ?? [], ...foundOnDisk(memory)].map((look) => [`${look[0]}\0${look[1]}`, look])).values()],
    });
    let carriedOut = readWithValues(command, undefined, seen, known);
    let reason = checkFound(command, carriedOut);
    let forAny: Pick<ReadingForAny, 'forAny' | 'onlyNames'> | undefined;
    if (reason !== undefined && known && isOfUse(known.forAny)) {
      // That can be because of what it does with other arguments.
      forAny = { forAny: ofNoUse(known.forAny), onlyNames: known.onlyNames };
      carriedOut = readWithValues(command, undefined, seen, forAny);
      reason = checkFound(command, carriedOut);
    }
    return {
      reading: { ...carriedOut, ...dependsOn() }, reason, verdict: verdictOn(command, carriedOut, reason, env, memory), forAny: forAny && { ...forAny, ...dependsOn() },
    };
  }, memory);
}

const verdictOn = (command: WithValues, read: CarriedOut, reason: string | undefined, env: string, memory: Memory): Verdict | undefined => {
  const onDisk = allFoundOnDisk(memory);
  return onDisk && { about: aboutFound(command, read, env), reason, onDisk };
};

const isOfUse = (forAny: ForAny): boolean => [...forAny.values()].some((each) => each !== undefined);
const ofNoUse = (forAny: ForAny): ForAny => new Map([...forAny.keys()].map((folder) => [folder, undefined]));

/** And what it does for `findForAny`. What comes of it is checked as well, so that nobody waits for that either. */
export function readForAny({ check: { command: others, folders: known, env }, folders, onlyNames }: ForAnyCheck, memory: Memory): ForAnyAnswer {
  const command: WithValues = { ...others, knownFolders: known && (() => known[0]) };
  return remembering(() => {
    const seen: Seen = { variables: new Map(), scripts: new Map() };
    let forAny = forAnyArguments(command.command, { ...surroundingsOf(command, undefined, seen), startsIn: folders }, command.isUnread, onlyNames);
    let verdict: Verdict | undefined;
    let holds = true;
    if (isOfUse(forAny)) {
      const read = readWithValues(command, undefined, seen, { forAny, onlyNames });
      const reason = checkFound(command, read);
      holds = read.openForAny.length === 0;
      if (reason === undefined) verdict = verdictOn(command, read, reason, env, memory);
      else forAny = ofNoUse(forAny);
    }
    return { forAny: { forAny, onlyNames, ...seen, onDisk: foundOnDisk(memory) }, holds, verdict };
  }, memory);
}

/** What was found is looked at again when something on the disk is otherwise by then: where its paths lead can have changed. */
function checkFound(
  { command, atWorst, knownFolders }: WithValues,
  { found, isWhole, areScriptsWhole }: CarriedOut,
  onWork?: (steps: number) => void,
): string | undefined {
  const everything = neverRunAtAll('deleting the whole system or your home folder');
  const check = (text: string, cwd: string, isUnfollowed: boolean): string | undefined => {
    onWork?.(text.length / CHARS_CHECKED_A_STEP);
    const plain = plainCommand(text, cwd);
    const never = builtInNeverRun(plain, cwd, undefined, knownFolders);
    return (isUnfollowed ? never.atWorst : never.builtIn)
      ?? (findDeletions({ commands: [text], inlineCode: [], cwd }).isNeverRun ? everything : undefined);
  };
  for (const { commands, cwd, isUnfollowed } of found) {
    if (check(commands.join('\n'), cwd, isUnfollowed) === undefined) continue;
    // It has to be one of them by itself, not what two of them would come to in one text.
    for (const each of commands) {
      const reason = check(each, cwd, isUnfollowed);
      if (reason !== undefined) return reason;
    }
  }
  if (atWorst && !(isWhole && areScriptsWhole)) return atWorst;
  return isWhole || !canDelete(command)
    ? undefined
    : 'This command does too much to be checked to its end for what is never run. Do it in smaller parts.';
}

/** Whether a command names a program that can do what is never run, or one that runs others, or runs one whose name isn't written there. */
function canDelete(command: string): boolean {
  const bare = command.replace(/["'\\]/g, '');
  return /(?<![\w-])(?:rm|chmod|dd|find|mkfs|shred|wipefs|eval|xargs|source|base64|xxd|(?:ba|da|z|k|a|fi)?sh)(?![\w-])/.test(bare)
    || /(?:^|[;&|({\n])[^\S\n]*(?:[$`]|\.\s)/.test(bare);
}

const WHERE_YOU_SAID_SO: Readonly<Record<ApprovalScope, string>> = {
  once: '',
  session: ' for this chat',
  workspace: ' for this project',
  always: ' for all projects',
};

const youSaid = (rule: RememberedRule): string => `You ${rule.action === 'deny' ? 'ruled this out' : 'allowed this'}${WHERE_YOU_SAID_SO[rule.scope]}.`;

/** What a rule has to do with a request that doesn't name what the rule is about. `said` is who made it, and for what. */
function whyItCounts({ rule, as }: FoundRule<RememberedRule | CompiledPolicyPackRule>, said: string): string | undefined {
  if (as === 'around') return `What this deletes, moves or copies has "${rule.pathPrefix}" in it, which ${said}.`;
  return as === 'unsure'
    ? `Part of this command can't be read, so it can't be told whether it is the "${rule.commandPrefix}" that ${said}.`
    : undefined;
}

const youRuledOut = (found: FoundRule<RememberedRule>): string =>
  whyItCounts(found, `you ruled out${WHERE_YOU_SAID_SO[found.rule.scope]}`) ?? youSaid(found.rule);

function packSays(found: FoundRule<CompiledPolicyPackRule>): string {
  const { packId, reason, action } = found.rule;
  const pack = `policy pack "${packId}" ${action === 'deny' ? 'does not allow' : 'has you confirm'}`;
  const why = whyItCounts(found, `the ${pack}`);
  if (why) return reason ? `${why} ${reason}` : why;
  return reason || `The ${pack} this.`;
}

/** `what` is worded for the decision model. The person sees the command itself, and here which program in it does that. */
function lostForGood(what: string): string {
  const program = /\b(?:via|to) "([^"]+)"$/.exec(what)?.[1];
  return `What ${program ? `"${program}"` : 'this'} deletes or overwrites can't be brought back.`;
}

/** Says of a file what it is also called, if a rule is about that name. */
function asOtherName(others: ReadonlyMap<string, readonly string[]> | undefined, is: (name: string) => boolean, root: string): string | undefined {
  const shown = (path: string): string => (isPathAtOrInside(path, root) ? relative(root, path) : path);
  for (const [path, names] of others ?? []) {
    const name = names.find(is);
    if (name !== undefined) return `"${shown(path)}" is another name of "${shown(name)}".`;
  }
  return undefined;
}

/** The tools of an `--ssh` session, and the one for registered SSH hosts. */
export const runsOnAnotherMachine = (toolName: string): boolean => toolName.startsWith('ssh.') || toolName === 'ssh_exec';

export async function evaluatePolicyRequest(ctx: PolicyGateEvalContext, rawReq: PolicyRequest): Promise<PolicyDecision> {
  const aside = new Aside(rawReq.signal);
  try {
    const deletions = await aside.run(() => findRequestedDeletions(rawReq));
    const decision = await aside.run(() => decide(ctx, rawReq, deletions, aside));
    if (decision.action === 'deny') return decision;
    const warnings = await aside.run(() => ctx.policyPackWarnings(rawReq));
    return {
      ...decision,
      // A path worked out on this machine would be wrong for another one.
      ...(deletions.paths.length > 0 && !runsOnAnotherMachine(rawReq.toolName) ? { deletes: deletions.paths } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    return { action: 'deny', reason: notChecked(err), decidedBy: 'rule' };
  } finally {
    aside.end();
  }
}

function findRequestedDeletions(req: PolicyRequest): Deletions {
  const { dirs } = resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput);
  const language = codeLanguageOf(req);
  return findDeletions({
    commands: [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)],
    inlineCode: extractInlineCodeForTool(req.toolName, req.rawInput).map((code) => ({ language, code })),
    rawInput: req.rawInput,
    cwd: dirs.at(-1) ?? req.workspaceRoot,
  });
}

async function decide(ctx: PolicyGateEvalContext, rawReq: PolicyRequest, deletions: Deletions, aside: Aside): Promise<PolicyDecision> {
  // Enforce OS-native ManagedPolicy ceilings BEFORE any mode-based fast-paths (e.g. YOLO or Just-Vibes).
  const effectiveMode = applyManagedPolicyToPermissionMode(rawReq.mode, ctx.managedPolicy);
  const req: PolicyRequest = effectiveMode !== rawReq.mode ? { ...rawReq, mode: effectiveMode } : rawReq;

  // 0. Non-overridable capability & boundary guards (enforced unconditionally EVEN IN YOLO MODE):
  // 0a. MODEL_NEVER: owner-only/self-escalation operations blocked across all modes
  if (isModelNeverCapability(req.toolName, req.rawInput)) {
    return {
      action: 'deny',
      reason: `Only you can do this, not the agent: "${req.toolName}".`,
      decidedBy: 'rule',
    };
  }

  // Inspect inline code payloads (`python_ptc.code`, `repl.expression`) for MODEL_NEVER calls,
  // embedded shell commands, catastrophic Python/JS file/device ops, and owner never-run rules.
  const inlineCodeSnippets = extractInlineCodeForTool(req.toolName, req.rawInput);
  const inlineCodeInspections = inlineCodeSnippets.map((code) => ({
    code,
    result: inspectInlineCode(code),
  }));
  for (const { result } of inlineCodeInspections) {
    if (result.modelNeverCalls.length > 0) {
      return {
        action: 'deny',
        reason: `Only you can do this, not the agent: "${result.modelNeverCalls[0]}", which this code calls.`,
        decidedBy: 'rule',
      };
    }
  }

  // 0b. Unverifiable command input: fail closed unconditionally
  if (req.rawCommandUnverifiable) {
    return {
      action: 'deny',
      reason: notRunUnchecked(req.rawCommandUnverifiable),
      decidedBy: 'rule',
    };
  }

  // Collect ALL command strings up front (`req.command` + polymorphic `req.rawInput` / `metadata` fields).
  // Any action carrying a shell command cannot fast-path as `riskClass: 'read'` — promote to `'exec'` so
  // non-owner, Plan, Ask, and Jev rails inspect all commands uniformly.
  const allRawCommands = [
    ...(req.command ? [req.command] : []),
    ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
  ];
  const hasShellCommands = allRawCommands.length > 0;
  const hasUnrecoverableFileOps = Boolean(detectUnrecoverableFileOps(req.rawInput));
  const effectiveRiskClass: RiskClass =
    req.riskClass === 'read' && hasShellCommands
      ? 'exec'
      : req.riskClass === 'read' && hasUnrecoverableFileOps
        ? 'write'
        : req.riskClass;

  // 0b2. Managed policy OS containment requirement: fail closed unless `req.sandboxed === true`
  if (
    ctx.managedPolicy?.limits?.requireOsContainment === true
    && (effectiveRiskClass === 'exec' || hasShellCommands)
    && req.sandboxed !== true
  ) {
    return {
      action: 'deny',
      reason: `The managed policy of this computer (${ctx.managedPolicy.organization}) lets commands run only in the sandbox, and this one would run outside it.`,
      decidedBy: 'rule',
    };
  }

  // 0c. Non-owner turn input boundary: non-owner sessions stay strictly read-only in EVERY mode (even yolo)
  if (req.turnInputParty?.party === 'other' && effectiveRiskClass !== 'read') {
    const who = req.turnInputParty.who ? ` (${req.turnInputParty.who})` : '';
    return {
      action: 'deny',
      reason: `This work was not started by you${who}, so it may only read. "${req.toolName}" was not run.`,
      decidedBy: 'rule',
    };
  }

  // A deletion that doesn't name the actual path goes back to the agent at every level. Root and home are left to the list below.
  const unnamedDeletion: PolicyDecision | undefined = deletions.refused !== undefined && req.typedByUser !== true
    ? { action: 'deny', reason: deletions.refused, decidedBy: 'rule' }
    : undefined;
  if (unnamedDeletion && !deletions.rootOrHome) return unnamedDeletion;

  // 0d. Owner & built-in NEVER-RUN hard-deny rail: enforced unconditionally EVEN IN YOLO MODE.
  // Inspect BOTH `req.command`, all command-bearing fields in `req.rawInput` (`command`, `cmd`, `script`, `commands`),
  // AND inline code fields (`python_ptc.code`, `repl.expression`) across BOTH `req.workspaceRoot` AND every
  // candidate working directory from `req.rawInput`.
  const { dirs: candidateCwds } = resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput);
  const cmdCandidates: string[] = [];
  // GoodVibes' own rules read the command in plain form; rules from the user and from policy packs, the model and the card have it as written.
  const { req: writtenOut, knownFolders } = withFoldersWrittenOut(req);
  const inPlainForm = plainRequest(writtenOut);
  const plainOnly = theOneCommand(allRawCommands) === undefined
    ? undefined
    : inPlainForm.command ?? extractCommandCandidatesFromRawInput(inPlainForm.rawInput)[0];
  const neverRunReasonOf = (command: string, plain?: string, folders?: KnownFolders, isElsewhere?: boolean): Promise<string | undefined> =>
    checkNeverRun(aside, ctx.customNeverRun, ctx.policyPackNeverRun, command, req.workspaceRoot, req.rawInput, plain, folders, isElsewhere);
  const noteCandidates = async (command: string): Promise<void> => {
    for (const expanded of await aside.run(() => expandShellCommandCandidates(command, req.workspaceRoot, req.rawInput))) {
      if (!cmdCandidates.includes(expanded)) cmdCandidates.push(expanded);
    }
  };
  for (const rawCmd of new Set(allRawCommands)) {
    const neverRunReason = await neverRunReasonOf(rawCmd, plainOnly, knownFolders, runsOnAnotherMachine(req.toolName));
    if (neverRunReason) {
      return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
    }
    await noteCandidates(rawCmd);
  }

  if (inlineCodeInspections.length > 0) {
    const activeCustomNeverRun: CompiledNeverRunPattern[] = [...ctx.customNeverRun];
    for (const list of ctx.policyPackNeverRun.values()) {
      for (const item of list) activeCustomNeverRun.push(item);
    }
    for (const { code, result } of inlineCodeInspections) {
      if (result.directNeverRunReasons.length > 0) {
        return { action: 'deny', reason: result.directNeverRunReasons[0]!, decidedBy: 'rule' };
      }
      for (const extractedCmd of result.commands) {
        const neverRunReason = await neverRunReasonOf(extractedCmd);
        if (neverRunReason) {
          return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
        }
        await noteCandidates(extractedCmd);
      }
      if (activeCustomNeverRun.length > 0) {
        const customHit = namesNeverRun(code, codeLanguageOf(req), activeCustomNeverRun);
        if (customHit) {
          return { action: 'deny', reason: customHit, decidedBy: 'rule' };
        }
        if (result.hasDynamicShellExec) {
          return {
            action: 'deny',
            reason: "This code runs a command that is only known when it runs, so it can't be checked against your never-run rules.",
            decidedBy: 'rule',
          };
        }
      }
    }
  }

  if (unnamedDeletion) return unnamedDeletion;
  const request = { req, deletions, effectiveRiskClass, allRawCommands, cmdCandidates, candidateCwds, inPlainForm, knownFolders };
  return aside.run(() => decideByRules(ctx, request, aside));
}

/** From so many characters on, what the rules look at is found out in several steps, so that everything else goes on in between. */
const LONG_COMMAND = 50_000;

/** What takes long for a long command is remembered, so the rules don't have to find it out again. */
async function decideInSteps(ctx: PolicyGateEvalContext, request: ReadRequest, aside: Aside): Promise<PolicyDecision> {
  const { commands, candidates } = await aside.run(() => plainReadings(request));
  for (const command of candidates) await aside.run(() => pathMatchesSensitivePattern(command));
  for (const command of commands) {
    for (const cwd of request.candidateCwds) await aside.run(() => walkShellCommand(command, { cwd, readScripts: true, knownFolders: request.knownFolders }));
  }
  const reach = await aside.run(() => reachesProductPastGate(reachOf(request)));
  return aside.run(() => decideByRules(ctx, { ...request, reach }, aside));
}

/** The commands of a request in plain form, and what can be read out of each. */
function plainReadings({ req, allRawCommands, cmdCandidates, inPlainForm: plainReq }: ReadRequest): { readonly commands: readonly string[]; readonly candidates: readonly string[] } {
  if (plainReq === req) return { commands: allRawCommands, candidates: cmdCandidates };
  const commands = [
    ...(plainReq.command ? [plainReq.command] : []),
    ...extractCommandCandidatesFromRawInput(plainReq.rawInput, plainReq.command),
  ];
  return { commands, candidates: [...new Set(commands.flatMap((c) => expandShellCommandCandidates(c, req.workspaceRoot, req.rawInput)))] };
}

/** What is looked at for whether it reaches GoodVibes itself. */
const reachOf = ({ req, inPlainForm: plainReq, knownFolders }: ReadRequest): Parameters<typeof reachesProductPastGate>[0] => ({
  sessionId: req.sessionId,
  toolName: req.toolName,
  workspaceRoot: req.workspaceRoot,
  command: plainReq.command,
  targetPaths: req.targetPaths,
  rawInput: plainReq.rawInput,
  ownsItsInput: req.ownsItsInput,
  goodvibesHomes: req.goodvibesHomes,
  knownFolders,
  ...(req.sandboxed !== undefined ? { sandboxed: req.sandboxed } : {}),
});

/** What `decide` found out about a request that isn't on the never-run list. */
interface ReadRequest {
  readonly req: PolicyRequest;
  readonly deletions: Deletions;
  readonly effectiveRiskClass: RiskClass;
  readonly allRawCommands: readonly string[];
  readonly cmdCandidates: readonly string[];
  readonly candidateCwds: readonly string[];
  /** With the temporary folders in it, and that in plain form. */
  readonly inPlainForm: PolicyRequest;
  readonly knownFolders: KnownFolders | undefined;
  /** Whether it reaches GoodVibes itself, once that was found out in steps. */
  readonly reach?: ReturnType<typeof reachesProductPastGate>;
}

/** `otherNames`: what else the files it uses are called, once that was looked up. */
async function decideByRules(
  ctx: PolicyGateEvalContext,
  request: ReadRequest,
  aside: Aside,
  otherNames?: ReadonlyMap<string, readonly string[]>,
): Promise<PolicyDecision> {
  const { req, deletions, effectiveRiskClass, allRawCommands, cmdCandidates, candidateCwds, inPlainForm: plainReq, knownFolders } = request;
  const hasShellCommands = allRawCommands.length > 0;

  // 0b. Explicit remembered & policy-pack DENY rules MUST run BEFORE Step 0e (`reachesProductPastGate` -> `ask`)
  //     so an explicit `deny` rule is never downgraded into a user-approvable `ask`. YOLO skips the saved ones, but
  //     not the tools turned off for this session (`--disallowed-tools`).
  if (ctx.matchTool(req, 'deny', 'session')) {
    return { action: 'deny', reason: `"${req.toolName}" is turned off for this chat.`, decidedBy: 'memory' };
  }
  if (req.mode !== 'yolo') {
    const keptDeny = ctx.matchKept(req, deletions.paths, 'deny');
    if (keptDeny) return { action: 'deny', reason: youSaid(keptDeny), decidedBy: 'memory' };
    const memDeny = ctx.matchMemory(req, 'deny', { cmdCandidates, candidateCwds, deletes: deletions.paths });
    if (memDeny) return { action: 'deny', reason: youRuledOut(memDeny), decidedBy: 'memory' };
    const packDeny = ctx.matchPolicyPackRules(req, 'deny', { cmdCandidates, candidateCwds, deletes: deletions.paths });
    if (packDeny) return { action: 'deny', reason: packSays(packDeny), decidedBy: 'rule' };
  }

  // Max and YOLO run whatever the lists above let through.
  const forOwner = req.turnInputParty?.party === 'owner';
  if (forOwner && (req.mode === 'just-vibes' || req.mode === 'yolo')) {
    return { action: 'allow', reason: `Runs at ${req.mode === 'yolo' ? 'YOLO' : 'Max'}.`, decidedBy: 'rule' };
  }
  // High does the same when no decision model is set, or the one that is set does not answer. Medium asks the user then.
  const canRunLikeMax = modelDecidesAlone(req)
    && applyManagedPolicyToPermissionMode('just-vibes', ctx.managedPolicy) === 'just-vibes';
  if (canRunLikeMax && !ctx.jev) return runsLikeMax('unconfigured');

  // The user is asked once about each purchase, by its own card. Only a rule that names the tool asks here as well.
  if (
    forOwner && req.mode !== 'plan' && PURCHASE_TOOLS.has(req.toolName)
    && !ctx.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds })
  ) {
    return { action: 'allow', reason: 'The purchase has a question of its own.', decidedBy: 'rule' };
  }

  // What the user allowed for the session, the workspace or always is not asked again, whichever rule below would ask.
  if (req.mode !== 'plan' && req.turnInputParty?.party !== 'other') {
    const kept = ctx.matchKept(req, deletions.paths, 'allow');
    if (kept) {
      return { action: 'allow', reason: youSaid(kept), decidedBy: 'memory' };
    }
  }

  if (request.reach === undefined && allRawCommands.some(({ length }) => length > LONG_COMMAND)) return decideInSteps(ctx, request, aside);

  // The rules below ask the user. At High they tell the decision model what they noticed instead, and it decides.
  const decidesAlone = modelDecidesAlone(req);
  const goesToModel = ctx.jev !== undefined && decidesAlone;
  let noticed: { readonly rule: PolicyDecision; readonly concern: string } | undefined;
  const held = (rule: PolicyDecision, concern: string): PolicyDecision | undefined => {
    if (!goesToModel) return rule;
    noticed ??= { rule, concern };
    return undefined;
  };

  const { commands: plainCommands, candidates: plainCandidates } = plainReadings(request);

  // 0e. Product-reach probe: actions touching GoodVibes binaries or ~/.goodvibes state are not approved by a rule.
  //     Pass raw commands (never quote-stripped `cmdCandidates`) so `reachesProductPastGate`'s built-in AST walker preserves POSIX quoting boundaries.
  const reachInput = reachOf(request);
  const atFirst = request.reach ?? reachesProductPastGate(reachInput);
  // Before that counts, a script is read like a typed command.
  const productReach = atFirst.reachesProduct && hasShellCommands && req.mode !== 'plan'
    ? reachesProductPastGate({ ...reachInput, scriptsInPlainForm: true })
    : atFirst;
  if (productReach.reachesProduct) {
    const isNonOwner = req.turnInputParty?.party === 'other';
    const mustDeny = req.mode === 'plan' || isNonOwner;
    const why = productReach.reason ? ` ${productReach.reason}` : '';
    const what = isNonOwner ? "It may reach GoodVibes' own files, and this work was not started by you." : "It may reach GoodVibes' own files.";
    const rule: PolicyDecision = {
      action: mustDeny ? 'deny' : 'ask',
      reason: productReach.isTooMuch ? `${why.trim()}${isNonOwner ? ' This work was not started by you.' : ''}` : `${what}${why}`,
      decidedBy: 'rule',
      reachesProduct: true,
      ...(!mustDeny ? { hardBoundary: true } : {}),
    };
    const answer = held(rule, productReach.isTooMuch ? why.trim() : `it may reach GoodVibes' own files (${productReach.reason ?? 'not known how'})`);
    if (answer) return answer;
  }

  // 1. Destructive command rail (applies BEFORE Plan mode too; yolo may override non-catastrophic commands).
  if (plainCandidates.length > 0 && !noticed) {
    let withPlainScripts: readonly string[] | undefined;
    const doesIt = (test: (command: string) => boolean): boolean => {
      if (!plainCandidates.some(test)) return false;
      withPlainScripts ??= req.mode === 'plan'
        ? plainCandidates
        : plainCommands.flatMap((c) => expandShellCommandCandidates(c, req.workspaceRoot, req.rawInput, true));
      return withPlainScripts.some(test);
    };
    for (const { test, label } of DESTRUCTIVE_COMMAND_PATTERNS) {
      if (doesIt(test)) {
        if (req.mode === 'yolo') {
          return { action: 'allow', reason: `Runs at YOLO (${label}).`, decidedBy: 'rule' };
        }
        if (req.mode === 'plan') {
          return { action: 'deny', reason: `Not in Plan mode: ${label}.`, decidedBy: 'rule' };
        }
        const answer = held({ action: 'ask', reason: `It can do a lot of harm: ${label}.`, decidedBy: 'rule', hardBoundary: true }, label);
        if (answer) return answer;
      }
    }
  }

  const expandedTargetPaths = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, inputWithPaths(req));
  const expandedCmdPaths = plainCommands.length > 0
    ? expandCommandPathsForSensitiveCheck(plainCommands, req.workspaceRoot, req.rawInput, knownFolders)
    : [];
  // What a rule says of a file by its name holds for each of its names (hard links). They have to be looked for, and what is
  // remembered of this request only holds for work without a pause, so after that all is gone through once more.
  const usedPaths = [...expandedTargetPaths, ...expandedCmdPaths];
  if (!otherNames && !runsOnAnotherMachine(req.toolName) && usedPaths.some(hasSeveralNames)) {
    const found = await otherNamesIn([req.workspaceRoot, ...(req.additionalWorkspaceRoots ?? [])], usedPaths);
    return aside.run(() => decideByRules(ctx, request, aside, found));
  }
  const isSensitiveByItself =
    usedPaths.some((p) => pathMatchesSensitivePattern(p))
    || plainCandidates.some((c) => pathMatchesSensitivePattern(c));
  const sensitiveAs = isSensitiveByItself ? undefined : asOtherName(otherNames, pathMatchesSensitivePattern, req.workspaceRoot);
  if (isSensitiveByItself || sensitiveAs !== undefined) {
    const also = sensitiveAs === undefined ? '' : ` ${sensitiveAs}`;
    if (req.turnInputParty?.party === 'other') {
      return {
        action: 'deny',
        reason: `It uses a file that usually holds passwords or keys, and this work was not started by you.${also}`,
        decidedBy: 'rule',
      };
    }
    if (req.mode !== 'yolo') {
      if (req.mode === 'plan') {
        return {
          action: 'deny',
          reason: `Not in Plan mode: it uses a file that usually holds passwords or keys.${also}`,
          decidedBy: 'rule',
        };
      }
      const answer = held({
        action: 'ask',
        reason: `It uses a file that usually holds passwords or keys.${also}`,
        decidedBy: 'rule',
        hardBoundary: true,
      }, 'it uses a file that usually holds passwords or keys');
      if (answer) return answer;
    }
  }

  // Inspect ALL extracted command strings (req.command + polymorphic rawInput fields) for read-only & memory fast-paths
  const allCommandsReadOnly =
    plainCommands.length > 0 && plainCommands.every((c) => isSafeReadOnlyShellCommand(c));
  const hasSecondaryDifferingCommand =
    allRawCommands.length > 1 && new Set(allRawCommands.map((c) => c.trim())).size > 1;

  // 1b. Run-by-itself auto-execution file write rail:
  //     writing shell startup files, git/husky hooks, direnv configs, MCP/hook configs, `.pth` site hooks,
  //     cron/systemd/LaunchAgents units, or files on `$PATH` installs code that runs automatically outside the gate.
  //     Enforced as a hardBoundary rail in `just-vibes`, `jev-decides`, and `ask` (and `deny` in `plan`);
  //     read-only inspection of `~/.bashrc` stays unaffected.
  if (
    req.mode !== 'yolo'
    && !noticed
    && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'admin' || hasShellCommands)
  ) {
    const byItself = detectRunByItselfMutation(
      plainReq,
      effectiveRiskClass,
      plainCommands,
      candidateCwds,
      allCommandsReadOnly,
      knownFolders,
      otherNames,
    ) ?? (usedPaths.some(namesGitHook) || plainCandidates.some(namesGitHook) || asOtherName(otherNames, namesGitHook, req.workspaceRoot) !== undefined
      ? mayChangeGitHook(plainCommands, candidateCwds, RUN_BY_ITSELF_WRITER_PROGS, knownFolders)
      : undefined);
    if (byItself) {
      const [does, why] = typeof byItself === 'string'
        ? [`it changes "${byItself}", which runs by itself later`, '']
        : ['it may change something that runs by itself later', ` ${byItself.why}`];
      if (req.mode === 'plan') {
        return { action: 'deny', reason: `Not in Plan mode: ${does}.${why}`, decidedBy: 'rule' };
      }
      const answer = held({
        action: 'ask',
        reason: `I${does.slice(1)} without you being asked.${why}`,
        decidedBy: 'rule',
        hardBoundary: true,
      }, `${does}${why && `.${why}`}`);
      if (answer) return answer;
    }
  }

  // 1c. Opaque working directory rail: commands with relative targets or relative redirects after
  //     dynamic/conditional `cd` must require confirmation in all non-YOLO modes (and deny in Plan).
  if (req.mode !== 'yolo' && !noticed && plainCommands.length > 0) {
    for (const rawCmd of plainCommands) {
      for (const cwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd, readScripts: true, knownFolders });
        const opaqueReason = findOpaqueCwdRelativeReason(walked.programs);
        if (opaqueReason) {
          if (req.mode === 'plan') {
            return {
              action: 'deny',
              reason: `Not in Plan mode. ${opaqueReason}`,
              decidedBy: 'rule',
            };
          }
          const answer = held({ action: 'ask', reason: opaqueReason, decidedBy: 'rule', hardBoundary: true }, opaqueReason);
          if (answer) return answer;
        }
      }
    }
  }

  // 2. Plan mode strictly permits safe read-only operations (while still honoring policy-pack `ask` rules).
  if (req.mode === 'plan') {
    const canAllowRead =
      (effectiveRiskClass === 'read' && !detectUnrecoverableFileOps(req.rawInput))
      || (effectiveRiskClass === 'exec' && allCommandsReadOnly);
    if (canAllowRead) {
      const planPackAsk = ctx.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds });
      if (planPackAsk) {
        return {
          action: 'ask',
          reason: packSays(planPackAsk),
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
      return {
        action: 'allow',
        reason: 'It only reads.',
        decidedBy: 'rule',
      };
    }
    return { action: 'deny', reason: `Not in Plan mode: ${WHAT_IT_DOES[effectiveRiskClass]}.`, decidedBy: 'rule' };
  }

  // 3. YOLO mode allows everything that passed hard-deny & product-reach rails.
  if (req.mode === 'yolo') {
    return { action: 'allow', reason: 'Runs at YOLO.', decidedBy: 'rule' };
  }

  // 3b. Deterministic hard-boundary rails hoisted to ALL non-YOLO modes (`just-vibes`, `ask`, `jev-decides`):
  //     security monotonicity requires `ask`/`jev-decides` (and remembered allow rules) to NEVER be looser than `just-vibes`.
  if (effectiveRiskClass === 'admin' && !noticed) {
    const answer = held(
      { action: 'ask', reason: 'It changes settings or access.', decidedBy: 'rule', hardBoundary: true },
      'it is an administration action',
    );
    if (answer) return answer;
  }
  const unrecoverableFileOp = noticed ? undefined : detectUnrecoverableFileOps(req.rawInput);
  if (unrecoverableFileOp) {
    const answer = held({
      action: 'ask',
      reason: lostForGood(unrecoverableFileOp),
      decidedBy: 'rule',
      hardBoundary: true,
    }, unrecoverableFileOp);
    if (answer) return answer;
  }
  if (plainCommands.length > 0 && !noticed) {
    for (const rawCmd of plainCommands) {
      for (const cwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd, readScripts: true, knownFolders });
        const unrecoverable = detectUnrecoverableDeletion(walked.programs, walked.assignments);
        if (unrecoverable) {
          const answer = held({
            action: 'ask',
            reason: lostForGood(unrecoverable),
            decidedBy: 'rule',
            hardBoundary: true,
          }, unrecoverable);
          if (answer) return answer;
        }
        const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(walked.programs, cwd, walked.assignments, true);
        if (catastrophicSysOp) {
          const answer = held({
            action: 'ask',
            reason: `It can do a lot of harm: ${catastrophicSysOp}.`,
            decidedBy: 'rule',
            hardBoundary: true,
          }, catastrophicSysOp);
          if (answer) return answer;
        }
        if (walked.tooDeep || walked.scriptTooLarge || walked.unreadReasons.length > 0) {
          const why = whyUnread(walked);
          const answer = held({ action: 'ask', reason: why, decidedBy: 'rule', hardBoundary: true }, why);
          if (answer) return answer;
        }
      }
    }
  }

  // 3b2. Volatile policy-pack ASK rules enforce explicit confirmation even in Just-Vibes mode.
  const packAsk = ctx.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds });
  if (packAsk) {
    const reason = packSays(packAsk);
    const answer = held({ action: 'ask', reason, decidedBy: 'rule', hardBoundary: true }, reason);
    if (answer) return answer;
  }

  // 3c. Just-Vibes mode allows remaining workspace actions.
  if (req.mode === 'just-vibes') {
    return { action: 'allow', reason: 'Runs at Max.', decidedBy: 'rule' };
  }

  // 4. Read-only tools are always low-risk when not touching sensitive paths.
  if (effectiveRiskClass === 'read' && !noticed) {
    return { action: 'allow', reason: 'It only reads.', decidedBy: 'rule' };
  }

  // 5. Remembered user approval rules (never allow-fast-path when polymorphic rawInput carries a differing secondary command)
  const mem = ctx.matchMemory(req, undefined, { cmdCandidates, candidateCwds });
  if (mem && (mem.rule.action === 'deny' || !hasSecondaryDifferingCommand)) {
    return { action: mem.rule.action, reason: youRuledOut(mem), decidedBy: 'memory' };
  }
  if (!hasSecondaryDifferingCommand) {
    const packAllow = ctx.matchPolicyPackRules(req, 'allow', { cmdCandidates, candidateCwds });
    if (packAllow) {
      return {
        action: 'allow',
        reason: packAllow.rule.reason || `The policy pack "${packAllow.rule.packId}" allows this.`,
        decidedBy: 'rule',
      };
    }
  }

  // 6. Ask mode asks the user directly.
  if (req.mode === 'ask') {
    return { action: 'ask', reason: `At Low you confirm this: ${WHAT_IT_DOES[effectiveRiskClass]}.`, decidedBy: 'rule' };
  }

  // 7. Jev decides mode: safe read-only shell commands pass fast, otherwise consult semantic JevEvaluator (fail-ask).
  if (effectiveRiskClass === 'exec' && allCommandsReadOnly && !noticed) {
    return { action: 'allow', reason: 'It only reads.', decidedBy: 'rule' };
  }

  const { jev } = ctx;
  if (jev) {
    const normalizedCommand = allRawCommands.length > 0
      ? [...new Set(allRawCommands.map((c) => c.trim()))].join(' ; ')
      : req.command;
    const allowCacheEligible = effectiveRiskClass !== 'exec' && !hasShellCommands;
    let cacheKey: string | undefined;
    if (allowCacheEligible) {
      try {
        const candidateKey = JSON.stringify([
          req.sessionId,
          req.mode,
          req.workspaceRoot,
          req.additionalWorkspaceRoots ?? null,
          req.toolName,
          effectiveRiskClass,
          req.battery ?? '',
          normalizedCommand ?? '',
          expandedTargetPaths,
          req.summary,
          req.rawInput ?? null,
          req.actsOn?.about ?? null,
          noticed?.concern ?? null,
          decidesAlone ? req.conversation?.().userRequest.at(-1) ?? '' : null,
        ]);
        if (candidateKey.length <= 8_192) {
          cacheKey = candidateKey;
        }
      } catch {
        cacheKey = undefined;
      }
    }
    const now = Date.now();
    const cached = cacheKey ? ctx.semanticAllowCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > now) {
      return { ...cached.decision, cached: true };
    }
    if (cached && cacheKey) {
      ctx.semanticAllowCache.delete(cacheKey);
    }

    const didNotAnswer = (modelUnavailableReason: string, reason: string): PolicyDecision => {
      // A cancelled request says nothing about the model.
      if (!req.signal?.aborted) {
        if (modelUnavailableReason !== 'unconfigured') ctx.setModelFailing(modelUnavailableReason);
        if (canRunLikeMax) return runsLikeMax(modelUnavailableReason);
      }
      return { action: 'ask', reason, decidedBy: 'jev', hardBoundary: true, modelUnavailableReason };
    };
    try {
      const concern = noticed?.concern;
      const res = await aside.unhurried(() => jev.evaluate({
        ...req,
        riskClass: effectiveRiskClass,
        ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
        ...(concern !== undefined ? { ruleConcern: concern } : {}),
      }));
      if (
        !res
        || typeof res !== 'object'
        || (res.verdict !== 'allow' && res.verdict !== 'deny' && res.verdict !== 'ask')
        || typeof res.reason !== 'string'
      ) {
        return didNotAnswer('malformed-response', "The decision model gave an answer that can't be used.");
      }
      if (res.modelUnavailableReason !== undefined) return didNotAnswer(res.modelUnavailableReason, res.reason);
      if (res.notAsked) {
        if (canRunLikeMax && ctx.modelFailing) return runsLikeMax('not-answering');
      } else {
        ctx.setModelFailing(undefined);
      }
      const decision: PolicyDecision = res.verdict === 'ask'
        ? {
            action: 'ask',
            reason: res.reason,
            decidedBy: 'jev',
            ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
            ...(res.hardBoundary ? { hardBoundary: true } : {}),
            ...(res.isolateNetwork !== undefined ? { isolateNetwork: res.isolateNetwork } : {}),
          }
        : res.verdict === 'allow'
          ? {
              action: 'allow',
              reason: res.reason,
              decidedBy: 'jev',
              ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
              ...(res.isolateNetwork !== undefined ? { isolateNetwork: res.isolateNetwork } : {}),
            }
          : {
              action: 'deny',
              reason: res.reason,
              decidedBy: 'jev',
              ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
            };
      if (decision.action === 'allow' && cacheKey) {
        if (ctx.semanticAllowCache.size >= SEMANTIC_CACHE_MAX) {
          const oldestKey = ctx.semanticAllowCache.keys().next().value;
          if (oldestKey !== undefined) ctx.semanticAllowCache.delete(oldestKey);
        }
        ctx.semanticAllowCache.set(cacheKey, {
          decision,
          expiresAt: now + SEMANTIC_CACHE_TTL_MS,
        });
      }
      return decision;
    } catch (err) {
      const modelUnavailableReason = describeModelUnavailableReason(err);
      return didNotAnswer(modelUnavailableReason, `The decision model did not answer (${modelUnavailableReason}).`);
    }
  }

  return {
    action: 'ask',
    reason: `No decision model is set up, so you confirm this: ${WHAT_IT_DOES[effectiveRiskClass]}.`,
    decidedBy: 'jev',
    hardBoundary: true,
    modelUnavailableReason: 'unconfigured',
  };
}
