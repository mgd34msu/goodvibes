/**
 * PolicyGate evaluation pipeline and never-run safety-rail verification.
 */

import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { RiskClass } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker } from './exposure.ts';
import { describeModelUnavailableReason, modelDecidesAlone } from './gate-reading.ts';
import { applyManagedPolicyToPermissionMode, type ManagedPolicy } from './managed-policy.ts';
import {
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  reachesProductPastGate,
} from './product-reach.ts';
import { shellQuoteArgv } from './product-reach-paths.ts';
import {
  extractSendRecipientsFromProgram,
  inspectShellSendRecipients,
  walkShellCommand,
  type ShellSendRecipient,
  type WalkedProgram,
} from './shell-ast/index.ts';
import { stripLldbShellOptions, WRAPPER_SPECS } from './shell-ast/wrapper-specs.ts';
import {
  checkOwnerApproval,
  describeContentTaint,
  exactMatchFieldsForOutgoing,
  findContentTaint,
  type OwnerApproval,
  type UntrustedContentLedger,
} from './taint/index.ts';
import { programText } from './taint/command-inputs.ts';
import { findCopiedText, type SendingCommand } from './taint/sent-files.ts';
import {
  SEMANTIC_CACHE_MAX,
  SEMANTIC_CACHE_TTL_MS,
  type CompiledNeverRunPattern,
  type CompiledPolicyPackRule,
  type JevEvaluator,
  type PolicyDecision,
  type PolicyRequest,
  type RememberedRule,
} from './policy-types.ts';
import { findDeletions, type Deletions } from './deletion-paths.ts';
import { plainCommand, plainRequest } from './plain-command.ts';
import {
  detectUnrecoverableDeletion,
  detectUnrecoverableFileOps,
  hasCatastrophicChmod,
  hasCatastrophicRm,
  hasCatastrophicRmInPrograms,
  hasCatastrophicSystemOpInPrograms,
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
  OPAQUE_DYNAMIC_EXEC_RE,
  pathMatchesSensitivePattern,
  resolveCandidateWorkingDirs,
  unquoteShellRuleWord,
} from './command-expansion.ts';
import { detectRunByItselfMutation } from './run-by-itself-mutation.ts';
import {
  checkInlineCodeAgainstCustomNeverRun,
  extractInlineCodeForTool,
  inspectInlineCode,
} from './inline-code-inspection.ts';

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
  readonly setModelFailing: (failing: boolean) => void;
  readonly taintPort: JudgmentPort | undefined;
  readonly exposure: ExposureTracker;
  readonly taintLedger: UntrustedContentLedger;
  readonly semanticAllowCache: Map<string, SemanticAllowCacheEntry>;
  readonly consumeMatchingOwnerApproval: (expected: {
    readonly action: string;
    readonly sessionId: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly nowMs?: number | undefined;
  }) => OwnerApproval | undefined;
  readonly matchMemory: (
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny',
    precomputed?: {
      readonly cmdCandidates?: readonly string[] | undefined;
      readonly candidateCwds?: readonly string[] | undefined;
    },
  ) => RememberedRule | undefined;
  readonly matchKept: (req: PolicyRequest, deletes: readonly string[], action: 'allow' | 'deny') => RememberedRule | undefined;
  readonly matchPolicyPackRules: (
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny' | 'ask',
    precomputed?: {
      readonly cmdCandidates?: readonly string[] | undefined;
      readonly candidateCwds?: readonly string[] | undefined;
    },
  ) => CompiledPolicyPackRule | undefined;
}

/** Network tools that only read: they send nothing but the lookup itself. */
const LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  'fetch',
  'web_search',
  'browser_open',
  'ha_list_states',
  'gitlab_mrs',
  'forgejo_prs',
  'bitbucket_prs',
  'bitbucket_issues',
  'azdo_prs',
  'azdo_work_items',
  'linear_issues',
  'jira_issues',
]);

/**
 * Whether an action could send out text the session read outside. At `high` and `max` only these are held by the
 * exposure rule; workspace writes, commands and lookups are what those levels approve.
 */
function sendsOutward(
  req: PolicyRequest,
  riskClass: PolicyRequest['riskClass'],
  rawCommands: readonly string[],
): boolean {
  if (req.turnInputParty?.party === 'other' || req.battery === 'memory-promotion') return true;
  if (riskClass === 'admin' || req.toolName.startsWith('mcp_')) return true;
  if (rawCommands.length > 0) {
    return rawCommands.some((command) =>
      inspectShellSendRecipients(command, req.workspaceRoot).recipients
        .some((r) => r.kind === 'email' || r.kind === 'messaging-api'));
  }
  return riskClass === 'network' && !LOOKUP_TOOLS.has(req.toolName);
}

/** This machine by name or address, or by a port alone, which is how some programs write it. */
const LOCAL_TARGET_RE = /^(?:(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)(?::\d+)?|:\d+)(?:[/?#]|$)/i;

const RAW_SOCKET_PROGRAMS: ReadonlySet<string> = new Set(['nc', 'ncat', 'netcat', 'telnet', 'socat']);

/** These copy files between machines or run something on another; most of what they are used for sends no text, so only a copied passage counts. */
const REMOTE_PROGRAMS: ReadonlySet<string> = new Set(['scp', 'rsync', 'sftp', 'ssh', 'slogin', 'autossh']);

const uploadsData = (r: ShellSendRecipient): boolean =>
  (r.sendsData === true || RAW_SOCKET_PROGRAMS.has(r.program)) && !LOCAL_TARGET_RE.test(r.target);

/** Commands that send data to another machine, as fields for the same content check `email_send` gets. */
function uploadFields(rawCommands: readonly string[], workingDirs: readonly string[]): Record<string, string> | undefined {
  const uploads = new Set<string>();
  for (const command of rawCommands) {
    for (const cwd of workingDirs) {
      if (!inspectShellSendRecipients(command, cwd).recipients.some(uploadsData)) continue;
      uploads.add(command);
      // What a script the command runs uploads is not in the command's own text.
      const own = new Set(walkShellCommand(command, { cwd, readScripts: false }).programs.map((p) => p.commandText));
      for (const program of walkShellCommand(command, { cwd, readScripts: true }).programs) {
        if (!own.has(program.commandText) && extractSendRecipientsFromProgram(program).some(uploadsData)) uploads.add(programText(program));
      }
    }
  }
  return uploads.size > 0 ? { command: [...uploads].join('\n') } : undefined;
}

/** The commands that could send files or text to another machine, in each folder they could run in. */
function sendingCommands(rawCommands: readonly string[], workingDirs: readonly string[]): SendingCommand[] {
  return rawCommands.flatMap((command) => workingDirs.flatMap((cwd) => {
    const { recipients } = inspectShellSendRecipients(command, cwd);
    const comparesText = recipients.some((r) => REMOTE_PROGRAMS.has(r.program) && !LOCAL_TARGET_RE.test(r.target));
    return comparesText || recipients.some(uploadsData) ? [{ command, cwd, comparesText }] : [];
  }));
}

/** Check whether a shell command violates built-in or owner never-run safety rails (used by both tool policy and command hooks). */
export function checkNeverRunWithPatterns(
  customNeverRun: readonly CompiledNeverRunPattern[],
  policyPackNeverRun: ReadonlyMap<string, readonly CompiledNeverRunPattern[]>,
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
  plain = plainCommand(command, resolveCandidateWorkingDirs(workspaceRoot, rawInput).dirs.at(-1)),
): string | undefined {
  const read = readForNeverRun(plain, workspaceRoot, rawInput);
  const builtIn = checkBuiltInNeverRun(plain, read);
  const own = [...customNeverRun, ...[...policyPackNeverRun.values()].flat()];
  if (builtIn !== undefined || own.length === 0) return builtIn;
  return checkOwnNeverRun(own, plain === command ? read : readForNeverRun(command, workspaceRoot, rawInput), workspaceRoot);
}

type NeverRunReading = ReturnType<typeof readForNeverRun>;

function readForNeverRun(command: string, workspaceRoot?: string, rawInput?: Readonly<Record<string, unknown>>) {
  const { dirs: candidateCwds, hasExplicitWorkingDir } = resolveCandidateWorkingDirs(workspaceRoot, rawInput);
  const readScripts = Boolean(workspaceRoot) || hasExplicitWorkingDir;
  const codeSnippets: string[] = [];
  const allPrograms: WalkedProgram[] = [];
  let astUnread: string | undefined;
  const walkedByCwd: Array<{ readonly cwd: string; readonly programs: readonly WalkedProgram[]; readonly assignments: readonly string[] }> = [];

  for (const cwd of candidateCwds) {
    const walked = walkShellCommand(
      command,
      {
        cwd,
        readScripts,
      },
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
    walkedByCwd.push({ cwd, programs: walked.programs, assignments: walked.assignments });
    for (const prog of walked.programs) allPrograms.push(prog);
  }

  const cmdCandidates = expandShellCommandCandidates(command, workspaceRoot, rawInput);
  return { cmdCandidates, allPrograms, walkedByCwd, codeSnippets, astUnread, readScripts };
}

function checkBuiltInNeverRun(command: string, read: NeverRunReading): string | undefined {
  const { cmdCandidates, allPrograms, walkedByCwd, astUnread, readScripts } = read;
  if (cmdCandidates.length === 0 && allPrograms.length === 0) return undefined;
  for (const { cwd, programs, assignments } of walkedByCwd) {
    if (hasCatastrophicRmInPrograms(programs, cwd, assignments, command) || cmdCandidates.some((c) => hasCatastrophicRm(c, cwd))) {
      return 'Blocked by never-run hard safety rail: catastrophic recursive deletion of root or home directory.';
    }
    const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(programs, cwd, assignments);
    if (catastrophicSysOp) {
      return `Blocked by never-run hard safety rail: ${catastrophicSysOp}.`;
    }
    for (const candidate of cmdCandidates) {
      const chmodOp = hasCatastrophicChmod(candidate, cwd);
      if (chmodOp) {
        return `Blocked by never-run hard safety rail: ${chmodOp}.`;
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
      const subWalked = walkShellCommand(trimmedSub, { cwd: baseCwd, readScripts });
      if (
        hasCatastrophicRmInPrograms(subWalked.programs, baseCwd, subWalked.assignments, trimmedSub)
        || hasCatastrophicRm(trimmedSub, baseCwd)
      ) {
        return 'Blocked by never-run hard safety rail: catastrophic recursive deletion of root or home directory.';
      }
      const subSysOp = hasCatastrophicSystemOpInPrograms(subWalked.programs, baseCwd, subWalked.assignments);
      if (subSysOp) {
        return `Blocked by never-run hard safety rail: ${subSysOp}.`;
      }
      const subChmodOp = hasCatastrophicChmod(trimmedSub, baseCwd);
      if (subChmodOp) {
        return `Blocked by never-run hard safety rail: ${subChmodOp}.`;
      }
      for (const { test, label } of BUILTIN_NEVER_RUN_PATTERNS) {
        if (test(trimmedSub)) {
          return `Blocked by never-run hard safety rail: ${label}.`;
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
      return `Blocked by never-run hard safety rail: ${label}.`;
    }
  }
  return undefined;
}

/** The entries the user or a policy pack added. */
function checkOwnNeverRun(
  own: readonly CompiledNeverRunPattern[],
  read: NeverRunReading,
  workspaceRoot: string | undefined,
): string | undefined {
  const { cmdCandidates, allPrograms, walkedByCwd, codeSnippets } = read;
  let { astUnread } = read;
  if (cmdCandidates.length === 0 && allPrograms.length === 0) return undefined;
  for (const { re, pattern, label } of own) {
    if (cmdCandidates.some((c) => re.test(c))) {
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
          return `Blocked by ${label}: dynamic argument to "${prog.program}" cannot be verified against owner never-run rule.`;
        }
      }
      // Word-window matching inside non-shell embedded code snippets (e.g. `subprocess.run(["npm", "publish", "--access=public"])`)
      for (const snippet of codeSnippets) {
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
            return `Blocked by ${label} (matched inside embedded script/code).`;
          }
        }
      }
    }
  }
  // Detect GNU sed/gsed shell execution (`e` / `s///e` / unreadable or same-command-modified `-f`) so piped/scripted sed cannot evade owner never-run rules.
  if (!astUnread) {
    const homeDir = process.env['HOME']?.trim() || homedir();
    astUnread = inspectSedProgramsForShellExec(walkedByCwd, homeDir, workspaceRoot);
  }
  if (astUnread || cmdCandidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c))) {
    return `Blocked by never-run safety rail: opaque dynamic shell evaluation/pipe cannot be verified against owner never-run rules${astUnread ? ` (${astUnread})` : ''}.`;
  }
  return undefined;
}

/** Medium and High without a decision model that answers. */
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

export async function evaluatePolicyRequest(ctx: PolicyGateEvalContext, rawReq: PolicyRequest): Promise<PolicyDecision> {
  const deletions = findRequestedDeletions(rawReq);
  const decision = await decide(ctx, rawReq, deletions);
  // `ssh.*` tools run on another machine: a path worked out on this one would be wrong.
  return decision.action !== 'deny' && deletions.paths.length > 0 && !rawReq.toolName.startsWith('ssh.')
    ? { ...decision, deletes: deletions.paths }
    : decision;
}

function findRequestedDeletions(req: PolicyRequest): Deletions {
  const { dirs } = resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput);
  const runtime = req.rawInput?.['runtime'];
  const language = /python/i.test(req.toolName) ? 'python' : typeof runtime === 'string' ? runtime : 'javascript';
  return findDeletions({
    commands: [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)],
    inlineCode: extractInlineCodeForTool(req.toolName, req.rawInput).map((code) => ({ language, code })),
    rawInput: req.rawInput,
    cwd: dirs.at(-1) ?? req.workspaceRoot,
  });
}

async function decide(ctx: PolicyGateEvalContext, rawReq: PolicyRequest, deletions: Deletions): Promise<PolicyDecision> {
  // Enforce OS-native ManagedPolicy ceilings BEFORE any mode-based fast-paths (e.g. YOLO or Just-Vibes).
  const effectiveMode = applyManagedPolicyToPermissionMode(rawReq.mode, ctx.managedPolicy);
  const req: PolicyRequest = effectiveMode !== rawReq.mode ? { ...rawReq, mode: effectiveMode } : rawReq;

  // 0. Non-overridable capability & boundary guards (enforced unconditionally EVEN IN YOLO MODE):
  // 0a. MODEL_NEVER: owner-only/self-escalation operations blocked across all modes
  if (isModelNeverCapability(req.toolName, req.rawInput)) {
    return {
      action: 'deny',
      reason: `Blocked by MODEL_NEVER policy: "${req.toolName}" requires direct owner action.`,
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
        reason: `Blocked by MODEL_NEVER policy: "${req.toolName}" inline code invokes "${result.modelNeverCalls[0]}" which requires direct owner action.`,
        decidedBy: 'rule',
      };
    }
  }

  // 0b. Unverifiable command input: fail closed unconditionally
  if (req.rawCommandUnverifiable) {
    return {
      action: 'deny',
      reason: `Blocked unverifiable command input: ${req.rawCommandUnverifiable}`,
      decidedBy: 'rule',
    };
  }

  // Collect ALL command strings up front (`req.command` + polymorphic `req.rawInput` / `metadata` fields).
  // Any action carrying a shell command cannot fast-path as `riskClass: 'read'` — promote to `'exec'` so
  // non-owner, exposure, Plan, Ask, and Jev rails inspect all commands uniformly.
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
      reason: `Managed policy (${ctx.managedPolicy.organization}) requires OS sandbox containment for execution; unsandboxed execution is blocked.`,
      decidedBy: 'rule',
    };
  }

  // 0c. Non-owner turn input boundary: non-owner sessions stay strictly read-only in EVERY mode (even yolo)
  if (req.turnInputParty?.party === 'other' && effectiveRiskClass !== 'read') {
    const who = req.turnInputParty.who ? ` (${req.turnInputParty.who})` : '';
    return {
      action: 'deny',
      reason: `Non-owner session${who} is restricted to read-only operations; blocked ${req.toolName} (${effectiveRiskClass}).`,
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
  const inPlainForm = plainRequest(req);
  const plainOnly = allRawCommands.length === 1
    ? inPlainForm.command ?? extractCommandCandidatesFromRawInput(inPlainForm.rawInput)[0]
    : undefined;
  for (const rawCmd of allRawCommands) {
    const neverRunReason = checkNeverRunWithPatterns(ctx.customNeverRun, ctx.policyPackNeverRun, rawCmd, req.workspaceRoot, req.rawInput, plainOnly);
    if (neverRunReason) {
      return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
    }
    for (const expanded of expandShellCommandCandidates(rawCmd, req.workspaceRoot, req.rawInput)) {
      if (!cmdCandidates.includes(expanded)) cmdCandidates.push(expanded);
    }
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
        const neverRunReason = checkNeverRunWithPatterns(
          ctx.customNeverRun,
          ctx.policyPackNeverRun,
          extractedCmd,
          req.workspaceRoot,
          req.rawInput,
        );
        if (neverRunReason) {
          return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
        }
        for (const expanded of expandShellCommandCandidates(extractedCmd, req.workspaceRoot, req.rawInput)) {
          if (!cmdCandidates.includes(expanded)) cmdCandidates.push(expanded);
        }
      }
      if (activeCustomNeverRun.length > 0) {
        const customHit = checkInlineCodeAgainstCustomNeverRun(code, activeCustomNeverRun);
        if (customHit) {
          return { action: 'deny', reason: customHit, decidedBy: 'rule' };
        }
        if (result.hasDynamicShellExec) {
          return {
            action: 'deny',
            reason: `Blocked by never-run safety rail: opaque dynamic shell execution inside "${req.toolName}" cannot be verified against owner never-run rules.`,
            decidedBy: 'rule',
          };
        }
      }
    }
  }

  if (unnamedDeletion) return unnamedDeletion;

  // 0b. Explicit remembered & policy-pack DENY rules MUST run BEFORE Step 0e (`reachesProductPastGate` -> `ask`)
  //     so an explicit `deny` rule is never downgraded into a user-approvable `ask` (unless yolo).
  if (req.mode !== 'yolo') {
    const memDeny = ctx.matchKept(req, deletions.paths, 'deny') ?? ctx.matchMemory(req, 'deny', { cmdCandidates, candidateCwds });
    if (memDeny) {
      return { action: 'deny', reason: `Matched remembered ${memDeny.scope} deny rule for ${req.toolName}.`, decidedBy: 'memory' };
    }
    const packDeny = ctx.matchPolicyPackRules(req, 'deny', { cmdCandidates, candidateCwds });
    if (packDeny) {
      return {
        action: 'deny',
        reason: packDeny.reason || `Blocked by policy pack "${packDeny.packId}" deny rule for ${req.toolName}.`,
        decidedBy: 'rule',
      };
    }
  }

  // Max and YOLO run whatever the lists above let through. With nobody there to answer, the rules below still apply.
  if (req.ownerPresent === true && (req.mode === 'just-vibes' || req.mode === 'yolo')) {
    return { action: 'allow', reason: `Runs at ${req.mode === 'yolo' ? 'YOLO' : 'Max'}.`, decidedBy: 'rule' };
  }
  // Medium and High do the same when no decision model is set, or the one that is set does not answer.
  const canRunLikeMax = req.ownerPresent === true
    && req.mode === 'jev-decides'
    && applyManagedPolicyToPermissionMode('just-vibes', ctx.managedPolicy) === 'just-vibes';
  if (canRunLikeMax && !ctx.jev) return runsLikeMax('unconfigured');

  // What the user allowed for the session, the workspace or always is not asked again, whichever rule below would ask.
  if (req.mode !== 'plan' && req.turnInputParty?.party !== 'other') {
    const kept = ctx.matchKept(req, deletions.paths, 'allow');
    if (kept) {
      return { action: 'allow', reason: `Matched remembered ${kept.scope} decision for ${req.toolName}.`, decidedBy: 'memory' };
    }
  }

  // The rules below ask the user. At High they tell the decision model what they noticed instead, and it decides.
  // At Medium they still ask, but while the model is failing it is asked first, as they only count when it answers again.
  const decidesAlone = modelDecidesAlone(req);
  const goesToModel = ctx.jev !== undefined && (decidesAlone || (canRunLikeMax && ctx.modelFailing));
  let noticed: { readonly rule: PolicyDecision; readonly concern: string } | undefined;
  const held = (rule: PolicyDecision, concern: string): PolicyDecision | undefined => {
    if (!goesToModel) return rule;
    noticed ??= { rule, concern };
    return undefined;
  };

  const plainReq = req.mode === 'plan' ? req : inPlainForm;
  const readAsWritten = plainReq === req;
  const plainCommands = readAsWritten
    ? allRawCommands
    : [
        ...(plainReq.command ? [plainReq.command] : []),
        ...extractCommandCandidatesFromRawInput(plainReq.rawInput, plainReq.command),
      ];
  const plainCandidates = readAsWritten
    ? cmdCandidates
    : [...new Set(plainCommands.flatMap((c) => expandShellCommandCandidates(c, req.workspaceRoot, req.rawInput)))];

  // 0e. Product-reach probe: actions touching GoodVibes binaries or ~/.goodvibes state are not approved by a rule.
  //     Pass raw commands (never quote-stripped `cmdCandidates`) so `reachesProductPastGate`'s built-in AST walker preserves POSIX quoting boundaries.
  const productReach = reachesProductPastGate({
    toolName: req.toolName,
    workspaceRoot: req.workspaceRoot,
    command: plainReq.command,
    targetPaths: req.targetPaths,
    rawInput: plainReq.rawInput,
    goodvibesHomes: req.goodvibesHomes,
    ...(req.sandboxed !== undefined ? { sandboxed: req.sandboxed } : {}),
  });
  if (productReach.reachesProduct) {
    const isNonOwner = req.turnInputParty?.party === 'other';
    const mustDeny = req.mode === 'plan' || isNonOwner;
    const rule: PolicyDecision = {
      action: mustDeny ? 'deny' : 'ask',
      reason: isNonOwner
        ? `Non-owner session cannot access GoodVibes internals: ${productReach.reason ?? 'Action reaches GoodVibes state.'}`
        : `Product-reach guard: ${productReach.reason ?? 'Action reaches GoodVibes internals and requires explicit owner confirmation.'}`,
      decidedBy: 'rule',
      reachesProduct: true,
      ...(!mustDeny ? { hardBoundary: true } : {}),
    };
    const answer = held(rule, `it may reach GoodVibes' own files (${productReach.reason ?? 'not known how'})`);
    if (answer) return answer;
  }

  // 1. Destructive command rail (applies BEFORE Plan mode too; yolo may override non-catastrophic commands).
  if (plainCandidates.length > 0 && !noticed) {
    for (const { test, label } of DESTRUCTIVE_COMMAND_PATTERNS) {
      if (plainCandidates.some((c) => test(c))) {
        if (req.mode === 'yolo') {
          return { action: 'allow', reason: `Allowed in YOLO mode (${label}).`, decidedBy: 'rule' };
        }
        if (req.mode === 'plan') {
          return { action: 'deny', reason: `Requires confirmation: ${label}.`, decidedBy: 'rule' };
        }
        const answer = held({ action: 'ask', reason: `Requires confirmation: ${label}.`, decidedBy: 'rule', hardBoundary: true }, label);
        if (answer) return answer;
      }
    }
  }

  const expandedTargetPaths = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, req.rawInput);
  const expandedCmdPaths = plainCommands.length > 0
    ? expandCommandPathsForSensitiveCheck(plainCommands, req.workspaceRoot, req.rawInput)
    : [];
  const touchesSensitivePath =
    expandedTargetPaths.some((p) => pathMatchesSensitivePattern(p))
    || expandedCmdPaths.some((p) => pathMatchesSensitivePattern(p))
    || plainCandidates.some((c) => pathMatchesSensitivePattern(c));
  if (touchesSensitivePath) {
    if (req.turnInputParty?.party === 'other') {
      return {
        action: 'deny',
        reason: 'Non-owner session cannot access sensitive credential or key files.',
        decidedBy: 'rule',
      };
    }
    if (req.mode !== 'yolo') {
      if (req.mode === 'plan') {
        return {
          action: 'deny',
          reason: 'Accessing a sensitive credential or key file requires approval.',
          decidedBy: 'rule',
        };
      }
      const answer = held({
        action: 'ask',
        reason: 'Accessing a sensitive credential or key file requires approval.',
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

  // 1b. Run-by-itself auto-execution file write rail (`main@0793f5bee:gate/run-by-itself.ts`):
  //     writing shell startup files, git/husky hooks, direnv configs, MCP/hook configs, `.pth` site hooks,
  //     cron/systemd/LaunchAgents units, or files on `$PATH` installs code that runs automatically outside the gate.
  //     Enforced as a hardBoundary rail in `just-vibes`, `jev-decides`, and `ask` (and `deny` in `plan`);
  //     read-only inspection of `~/.bashrc` stays unaffected.
  if (
    req.mode !== 'yolo'
    && !noticed
    && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'admin' || hasShellCommands)
  ) {
    const runByItselfTarget = detectRunByItselfMutation(
      plainReq,
      effectiveRiskClass,
      plainCommands,
      candidateCwds,
      allCommandsReadOnly,
    );
    if (runByItselfTarget) {
      if (req.mode === 'plan') {
        return {
          action: 'deny',
          reason: `Modifying auto-execution file "${runByItselfTarget}" is blocked in Plan mode.`,
          decidedBy: 'rule',
        };
      }
      const answer = held({
        action: 'ask',
        reason: `Modifying auto-execution file "${runByItselfTarget}" installs code that runs automatically outside the gate; confirm with owner.`,
        decidedBy: 'rule',
        hardBoundary: true,
      }, `it changes "${runByItselfTarget}", which runs by itself later`);
      if (answer) return answer;
    }
  }

  // 1c. Opaque working directory rail: commands with relative targets or relative redirects after
  //     dynamic/conditional `cd` must require confirmation in all non-YOLO modes (and deny in Plan).
  if (req.mode !== 'yolo' && !noticed && plainCommands.length > 0) {
    for (const rawCmd of plainCommands) {
      for (const cwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd, readScripts: true });
        const opaqueReason = findOpaqueCwdRelativeReason(walked.programs);
        if (opaqueReason) {
          if (req.mode === 'plan') {
            return {
              action: 'deny',
              reason: `Blocked in Plan mode: ${opaqueReason}.`,
              decidedBy: 'rule',
            };
          }
          const answer = held({ action: 'ask', reason: `Confirm ${opaqueReason}.`, decidedBy: 'rule', hardBoundary: true }, opaqueReason);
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
          reason: planPackAsk.reason || `Policy pack "${planPackAsk.packId}" requires confirmation for ${req.toolName}.`,
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
      return {
        action: 'allow',
        reason: effectiveRiskClass === 'read'
          ? 'Read-only operation allowed in Plan mode.'
          : 'Read-only inspection command allowed in Plan mode.',
        decidedBy: 'rule',
      };
    }
    return { action: 'deny', reason: `Tool "${req.toolName}" (${effectiveRiskClass}) is blocked in Plan mode.`, decidedBy: 'rule' };
  }

  // 2b. Exposure tightening & semantic per-field content-taint boundary:
  // A session that read untrusted outside content (web fetch, inbound email, MCP tool output)
  // requires confirmation on write/exec/network/admin UNLESS per-field `outgoingFields` are
  // supplied and verified clean (either by a valid single-use payload-bound `ownerApproval` or
  // by `findContentTaint` proving zero derivation from retained untrusted sources).
  // At `high` and `max` this holds only what sends something outward; a command that uploads data is asked about
  // only when it carries text that was read outside.
  const exposureApplies =
    req.mode !== 'yolo'
    && ctx.exposure.isExposed(req.sessionId)
    && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'network' || effectiveRiskClass === 'admin');
  const holdsOutward = exposureApplies
    && (req.selfDriving !== true || sendsOutward(req, effectiveRiskClass, allRawCommands));
  if (exposureApplies && !holdsOutward) {
    const copied = await findCopiedText(sendingCommands(allRawCommands, candidateCwds), ctx.taintLedger.getSources(req.sessionId));
    if (copied) {
      return {
        action: 'ask',
        reason: `This command sends text that was read outside: ${describeContentTaint([copied])}.`,
        decidedBy: 'rule',
        hardBoundary: true,
        taintFindings: [copied],
      };
    }
  }
  const uploads = exposureApplies && !holdsOutward ? uploadFields(allRawCommands, candidateCwds) : undefined;
  const outgoingFields = uploads ?? req.outgoingFields;
  if (holdsOutward || uploads) {
    const exposures = ctx.exposure.get(req.sessionId);
    // Every recorded untrusted exposure MUST have retained text in `taintLedger` AND neither
    // `exposure` nor `taintLedger` may have dropped/truncated evidence for this session.
    const allExposuresCovered =
      !ctx.exposure.isIncomplete(req.sessionId)
      && !ctx.taintLedger.isIncomplete(req.sessionId)
      && ctx.taintLedger.hasSources(req.sessionId)
      && exposures.every((e) => ctx.taintLedger.hasOrigin(req.sessionId, e.surface, e.origin));
    const hasNonEmptyOutgoingField =
      outgoingFields !== undefined
      && Object.values(outgoingFields).some((v) => typeof v === 'string' && v.trim().length > 0);
    if (hasNonEmptyOutgoingField && allExposuresCovered && (uploads !== undefined || allRawCommands.length === 0)) {
      try {
        const concreteFields: Record<string, string> = {};
        for (const [k, v] of Object.entries(outgoingFields)) {
          if (typeof v === 'string') concreteFields[k] = v;
        }
        const explicitApprovalCheck = req.ownerApproval
          ? checkOwnerApproval(req.ownerApproval, {
              action: req.toolName,
              sessionId: req.sessionId,
              fields: concreteFields,
            })
          : { ok: false as const, reason: '' };
        const storedApprovalMatched = !explicitApprovalCheck.ok
          && ctx.consumeMatchingOwnerApproval({
            action: req.toolName,
            sessionId: req.sessionId,
            fields: concreteFields,
          }) !== undefined;
        const approvalOk = explicitApprovalCheck.ok || storedApprovalMatched;
        if (!approvalOk) {
          const findings = await findContentTaint(
            outgoingFields,
            ctx.taintLedger.getSources(req.sessionId),
            {
              port: ctx.taintPort,
              signal: req.signal,
              exactMatchFields: req.exactMatchFields ?? exactMatchFieldsForOutgoing(outgoingFields),
              replyToEnvelopeSenders: req.replyToEnvelopeSenders,
              stripQuotedFields: req.stripQuotedFields,
              ownerAddresses: req.ownerAddresses,
              matchedOnly: uploads !== undefined,
            },
          );
          if (findings.length > 0) {
            return {
              action: 'ask',
              reason: `Untrusted content taint detected on ${req.toolName}: ${describeContentTaint(findings)}.`,
              decidedBy: 'rule',
              hardBoundary: true,
              taintFindings: findings,
            };
          }
        }
      } catch {
        // Fail closed on abort, oversize payload, or error during taint verification.
        return {
          action: 'ask',
          reason: `Untrusted content taint verification aborted or failed for ${req.toolName}; confirm with owner.`,
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
      // Per-field taint check proved this outward action is clean (not derived from untrusted text) -> proceed!
    } else {
      const origins = exposures.map((e) => `${e.surface}:${e.origin}`).join(', ');
      let recipientDetail = '';
      let detectedDestinations: string[] = [];
      if (allRawCommands.length > 0) {
        const targets: string[] = [];
        for (const rawCmd of allRawCommands) {
          const inspected = inspectShellSendRecipients(rawCmd, req.workspaceRoot);
          for (const r of inspected.recipients) targets.push(`${r.kind}:${r.target}`);
          if (inspected.unreadReasons.length > 0) targets.push(`unread:${inspected.unreadReasons[0]}`);
        }
        detectedDestinations = [...new Set(targets)].slice(0, 8);
        if (detectedDestinations.length > 0) {
          recipientDetail = ` [outward targets: ${detectedDestinations.slice(0, 4).join(', ')}]`;
        }
      }
      return {
        action: 'ask',
        reason: `This conversation read untrusted external content (${origins}); confirm ${req.toolName}${recipientDetail}.`,
        decidedBy: 'rule',
        hardBoundary: true,
        networkIsolatedByExposure: true,
        ...(detectedDestinations.length > 0 ? { detectedDestinations } : {}),
      };
    }
  }

  // 3. YOLO mode allows everything that passed hard-deny & product-reach rails.
  if (req.mode === 'yolo') {
    return { action: 'allow', reason: 'Allowed in YOLO mode.', decidedBy: 'rule' };
  }

  // 3b. Deterministic hard-boundary rails hoisted to ALL non-YOLO modes (`just-vibes`, `ask`, `jev-decides`):
  //     security monotonicity requires `ask`/`jev-decides` (and remembered allow rules) to NEVER be looser than `just-vibes`.
  if (effectiveRiskClass === 'admin' && !noticed) {
    const answer = held(
      { action: 'ask', reason: 'Admin action requires confirmation.', decidedBy: 'rule', hardBoundary: true },
      'it is an administration action',
    );
    if (answer) return answer;
  }
  const unrecoverableFileOp = noticed ? undefined : detectUnrecoverableFileOps(req.rawInput);
  if (unrecoverableFileOp) {
    const answer = held({
      action: 'ask',
      reason: `Confirm ${unrecoverableFileOp} (unrecoverable deletion rail).`,
      decidedBy: 'rule',
      hardBoundary: true,
    }, unrecoverableFileOp);
    if (answer) return answer;
  }
  if (plainCommands.length > 0 && !noticed) {
    for (const rawCmd of plainCommands) {
      for (const cwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd, readScripts: true });
        const unrecoverable = detectUnrecoverableDeletion(walked.programs, walked.assignments);
        if (unrecoverable) {
          const answer = held({
            action: 'ask',
            reason: `Confirm ${unrecoverable} (unrecoverable deletion rail).`,
            decidedBy: 'rule',
            hardBoundary: true,
          }, unrecoverable);
          if (answer) return answer;
        }
        const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(walked.programs, cwd, walked.assignments);
        if (catastrophicSysOp) {
          const answer = held({
            action: 'ask',
            reason: `Confirm ${catastrophicSysOp}.`,
            decidedBy: 'rule',
            hardBoundary: true,
          }, catastrophicSysOp);
          if (answer) return answer;
        }
        if (walked.tooDeep || walked.scriptTooLarge || walked.unreadReasons.length > 0) {
          const detail = walked.tooDeep
            ? 'command nested too deeply to inspect'
            : walked.scriptTooLarge
              ? 'referenced script exceeds inspection size limit'
              : walked.unreadReasons[0]!;
          const answer = held({
            action: 'ask',
            reason: `Confirm uninspectable command (${detail}).`,
            decidedBy: 'rule',
            hardBoundary: true,
          }, `part of the command could not be read (${detail})`);
          if (answer) return answer;
        }
      }
    }
  }

  // 3b2. Volatile policy-pack ASK rules enforce explicit confirmation even in Just-Vibes mode.
  const packAsk = ctx.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds });
  if (packAsk) {
    const reason = packAsk.reason || `Policy pack "${packAsk.packId}" requires confirmation for ${req.toolName}.`;
    const answer = held({ action: 'ask', reason, decidedBy: 'rule', hardBoundary: true }, reason);
    if (answer) return answer;
  }

  // 3c. Just-Vibes mode allows remaining workspace actions.
  if (req.mode === 'just-vibes') {
    return { action: 'allow', reason: 'Workspace action allowed in Just vibes mode.', decidedBy: 'rule' };
  }

  // 4. Read-only tools are always low-risk when not touching sensitive paths.
  if (effectiveRiskClass === 'read' && !noticed) {
    return { action: 'allow', reason: 'Safe read-only workspace operation.', decidedBy: 'rule' };
  }

  // 5. Remembered user approval rules (never allow-fast-path when polymorphic rawInput carries a differing secondary command)
  const mem = ctx.matchMemory(req, undefined, { cmdCandidates, candidateCwds });
  if (mem && (mem.action === 'deny' || !hasSecondaryDifferingCommand)) {
    return { action: mem.action, reason: `Matched remembered ${mem.scope} decision for ${req.toolName}.`, decidedBy: 'memory' };
  }
  if (!hasSecondaryDifferingCommand) {
    const packAllow = ctx.matchPolicyPackRules(req, 'allow', { cmdCandidates, candidateCwds });
    if (packAllow) {
      return {
        action: 'allow',
        reason: packAllow.reason || `Matched trusted policy pack "${packAllow.packId}" allow rule for ${req.toolName}.`,
        decidedBy: 'rule',
      };
    }
  }

  // 6. Ask mode asks the user directly.
  if (req.mode === 'ask') {
    return { action: 'ask', reason: `Confirm ${req.toolName} (${effectiveRiskClass}).`, decidedBy: 'rule' };
  }

  // 7. Jev decides mode: safe read-only shell commands pass fast, otherwise consult semantic JevEvaluator (fail-ask).
  if (effectiveRiskClass === 'exec' && allCommandsReadOnly && !noticed) {
    return { action: 'allow', reason: 'Read-only inspection command approved by Jev fast-path.', decidedBy: 'rule' };
  }

  if (ctx.jev) {
    const normalizedCommand = allRawCommands.length > 0
      ? [...new Set(allRawCommands.map((c) => c.trim()))].join(' ; ')
      : req.command;
    const allowCacheEligible = effectiveRiskClass !== 'exec' && !hasShellCommands;
    let cacheKey: string | undefined;
    if (allowCacheEligible) {
      try {
        const candidateKey = JSON.stringify([
          req.sessionId,
          ctx.exposure.getRevision(req.sessionId),
          ctx.taintLedger.getRevision(req.sessionId),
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
          req.outgoingFields ?? null,
          req.exactMatchFields ?? null,
          req.ownerAddresses ?? null,
          req.replyToEnvelopeSenders ?? null,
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
        if (modelUnavailableReason !== 'unconfigured') ctx.setModelFailing(true);
        if (canRunLikeMax) return runsLikeMax(modelUnavailableReason);
      }
      return { action: 'ask', reason, decidedBy: 'jev', hardBoundary: true, modelUnavailableReason };
    };
    try {
      const res = await ctx.jev.evaluate({
        ...req,
        riskClass: effectiveRiskClass,
        ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
        ...(noticed ? { ruleConcern: noticed.concern } : {}),
      });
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
        ctx.setModelFailing(false);
      }
      if (noticed && !decidesAlone) return noticed.rule;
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

  // Only with nobody there to answer, or where an organisation's limit rules out Max.
  return {
    action: 'ask',
    reason: `No decision model is set; confirm ${req.toolName} (${effectiveRiskClass}).`,
    decidedBy: 'jev',
    hardBoundary: true,
    modelUnavailableReason: 'unconfigured',
  };
}
