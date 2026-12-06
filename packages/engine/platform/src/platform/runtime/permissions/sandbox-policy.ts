/**
 * sandbox-policy.ts, the sandbox-aware INPUT to the exec permission decision.
 *
 * This is ordinary permission-layer policy, not a new enforcement path: given a
 * command and whether the per-command exec sandbox is active, it decides whether
 * a command that would otherwise prompt ("ask") under prompt mode can auto-allow
 * because it runs entirely inside the OS boundary with no host-access need, or
 * must still surface as an explicit escalation ask that NAMES what it wants
 * (network, host-privilege escalation). A consumer composes this with its existing decision machinery: when
 * the base policy would ask an exec, it consults this to see whether the sandbox
 * turns that ask into an allow.
 *
 * What host access a command needs (network, host privileges) is Jev's reading
 * (`engine.gate.sandbox-needs`, read by readCommandNeeds and passed in). The
 * catastrophic check is the gate's and the exec guard's, and stays in force
 * inside the sandbox: a boundary never buys a catastrophic command an allow.
 * This layer only ever RELAXES an ask to an allow for commands that need no
 * host access; it can never turn a deny into an allow.
 */

import { normalizeCommand, type CommandNeeds } from './normalization/index.js';
import { isEnvAssignmentToken } from './normalization/canonicalizer.js';
import { findArithmeticParenClose, isStandaloneRedirectOperator } from './normalization/tokenizer.js';
import { commandWalker, scanShellSubstitutions } from '../../gate/command-walk.js';
// Public clients must obtain the same reading that this policy consumes.
export { readCommandNeeds, type CommandNeeds } from './normalization/index.js';

export type SandboxPolicyEffect = 'allow' | 'ask';

export interface SandboxPolicyDecision {
  /** The resolved effect for this exec under the sandbox-aware policy. */
  readonly effect: SandboxPolicyEffect;
  /** Whether the command would run inside the boundary. */
  readonly sandboxed: boolean;
  /**
   * Named host-access needs when `effect` is 'ask' because of them (e.g.
   * "wants network"). Empty when the command is boundary-safe and auto-allowed,
   * or when the sandbox is inactive (base policy applies).
   */
  readonly escalations: string[];
  /** Human-readable justification for the decision. */
  readonly reason: string;
  /**
   * The one escalation the exec runner itself puts to the owner, with the exact
   * plan, right before the command starts: network for a command on the egress
   * allowlist. An approval gate in front of the runner leaves this one to the
   * runner, so the owner is asked once, inside the call that runs the command.
   */
  readonly askedAtRun?: string | undefined;
}

export interface SandboxPolicyInput {
  readonly command: string;
  /**
   * Whether the sandbox is genuinely active: the capability gate
   * is on, `sandbox.enabled` config is true, AND the host can provide a boundary.
   * When false, the base policy applies unchanged.
   */
  readonly sandboxActive: boolean;
  /** Command base names (or `*`) whose network access is re-enabled in the boundary; a command is covered only when every command in it is listed. */
  readonly egressAllowlist: readonly string[];
  /**
   * What the existing permission layer would decide for this exec absent the
   * sandbox (prompt mode → 'ask'). Returned unchanged when the sandbox is
   * inactive, so this policy is purely additive.
   */
  readonly baseEffectWhenNotSandboxed: SandboxPolicyEffect;
  /** What host access the command needs, read by Jev (normalization/classifier.ts readCommandNeeds). */
  readonly needs: CommandNeeds;
}

/**
 * The base command names of a shell command, for matching the owner's egress allowlist: every
 * segment (a newline separates commands like `;`) and the commands inside `$(...)`, backtick,
 * process, and parameter-expansion substitutions (including unquoted heredoc bodies, which the
 * tokenizer emits as substitution tokens). Empty when the command could not be read.
 * Unclosed substitutions or substitutions nested past depth 4 fail closed with an unlisted sentinel.
 */
export function commandBaseNames(command: string): string[] {
  const names = new Set<string>();
  const collect = (text: string, depth: number): void => {
    const normalized = normalizeCommand(text);
    if (normalized.truncated === true) {
      names.add('(rest of a command too long to read)');
    }
    for (const seg of normalized.segments) {
      let sawCommandWord = false;
      let skipNextRedirectTarget = false;
      let reparsedArith = false;
      for (const token of seg.tokens) {
        const raw = token.value;
        if (skipNextRedirectTarget) {
          skipNextRedirectTarget = false;
        } else if (token.type === 'redirect') {
          skipNextRedirectTarget = isStandaloneRedirectOperator(raw);
        } else if (!sawCommandWord) {
          if (raw === 'for') {
            sawCommandWord = true;
          } else if (raw.startsWith('((') && raw.endsWith('))') && findArithmeticParenClose(raw, 0) === raw.length - 1) {
            sawCommandWord = true;
            reparsedArith = true;
            if (depth >= 4) {
              names.add('(nested too deeply)');
            } else {
              collect(raw.slice(2, -2), depth + 1);
            }
          } else if (
            raw !== 'if' && raw !== 'then' && raw !== 'elif' && raw !== 'else'
            && raw !== 'do' && raw !== 'while' && raw !== 'until' && raw !== '{' && raw !== '!'
            && !isEnvAssignmentToken(raw)
          ) {
            sawCommandWord = true;
          }
        }
        const isArithToken = raw.startsWith('((') && raw.endsWith('))') && findArithmeticParenClose(raw, 0) === raw.length - 1;
        const scanned = isArithToken ? scanShellSubstitutions(raw.slice(2, -2), true) : scanShellSubstitutions(raw);
        if (scanned.unclosed) {
          names.add('(unclosed substitution)');
        }
        if (scanned.substitutions.length > 0) {
          if (depth >= 4) {
            names.add('(nested too deeply)');
            continue;
          }
          for (const inner of scanned.substitutions) collect(inner, depth + 1);
        }
      }
      if (!reparsedArith && seg.command.length > 0) names.add(seg.command);
    }
  };
  try {
    collect(command, 0);
    // Also walk all executable programs through `commandWalker` so function definitions
    // (`git () { curl ...; }; git`, `git () ( curl ... ); git`, `function ...`), `coproc`,
    // compound commands, subshells, wrappers, `eval`, and `sh -c` cannot smuggle unlisted
    // programs behind an allowlisted segment head.
    const walker = commandWalker<undefined>(
      (run) => {
        if (run.built) {
          names.add('(built command)');
        } else if (run.name.length > 0) {
          names.add(run.name);
        }
        return undefined;
      },
      {
        directory: undefined,
        tooDeep: () => {
          names.add('(nested too deeply)');
          return undefined;
        },
        onScriptTooLarge: () => {
          names.add('(unreadable command)');
          return undefined;
        },
        onUnread: () => {
          names.add('(unreadable command)');
          return undefined;
        },
        onCode: () => {
          names.add('(unreadable command)');
          return undefined;
        },
        readScripts: false,
      },
    );
    walker.command(command);
  } catch {
    return [];
  }
  return [...names];
}

/**
 * The command's base names that the owner's egress allowlist does not name. Empty when the list
 * is `*` or names every command. A command too long to read in full is never fully listed.
 */
export function unlistedBaseNames(command: string, egressAllowlist: readonly string[]): string[] {
  if (egressAllowlist.includes('*')) return [];
  const names = commandBaseNames(command);
  if (names.length === 0) return ['(unreadable command)'];
  const unlisted = names.filter((name) => !egressAllowlist.includes(name));
  // `<(cmd)` and `>(cmd)` run cmd too, and the tokenizer does not read inside them.
  if (/[<>]\(/.test(command)) unlisted.push('(process substitution)');
  try {
    if (!unlisted.includes('(rest of a command too long to read)') && normalizeCommand(command).truncated === true) {
      unlisted.push('(rest of a command too long to read)');
    }
  } catch { /* unreadable: already named above */ }
  return unlisted;
}

/**
 * Whether the owner's egress allowlist covers the WHOLE command: every command in it is named (or
 * the list is `*`). The network is opened for the entire shell command, so one listed command must
 * not carry an unlisted one with it. The list is the owner's setting; matching its names against
 * the parsed command names carries out that setting and interprets nothing.
 */
export function egressAllowed(command: string, egressAllowlist: readonly string[]): boolean {
  return unlistedBaseNames(command, egressAllowlist).length === 0;
}

/**
 * Decide, for a single exec, whether the active sandbox turns a base "ask" into
 * an "allow", or whether the command still needs a named escalation ask.
 */
export function decideSandboxedExec(input: SandboxPolicyInput): SandboxPolicyDecision {
  if (!input.sandboxActive) {
    return {
      effect: input.baseEffectWhenNotSandboxed,
      sandboxed: false,
      escalations: [],
      reason: 'sandbox not active; base permission policy applies unchanged',
    };
  }

  if (input.needs.provenance === 'classic' || input.needs.needsNetwork === null || input.needs.needsPrivilege === null) return {
    effect: 'ask', sandboxed: true, escalations: [],
    reason: 'Without a decision model, this did not assess command host-access needs; owner approval is required inside the sandbox',
  };

  const escalations: string[] = [];
  let askedAtRun: string | undefined;
  if (input.needs.needsNetwork) {
    const unlisted = unlistedBaseNames(input.command, input.egressAllowlist);
    if (unlisted.length === 0) askedAtRun = 'wants network (on egress allowlist, granted inside the boundary once approved)';
    escalations.push(askedAtRun ?? `wants network (not on egress allowlist: ${unlisted.join(', ')}; denied inside the boundary and approval does not change that; add it to sandbox.egressAllowlist)`);
  }
  if (input.needs.needsPrivilege) {
    escalations.push('wants host privilege escalation (the boundary never grants it: approving lets the command run inside the boundary without root, so it fails where it needs root)');
  }

  if (escalations.length > 0) {
    return {
      effect: 'ask',
      sandboxed: true,
      escalations,
      reason: `runs inside the sandbox boundary but needs host access: ${escalations.join('; ')}`,
      ...(askedAtRun ? { askedAtRun } : {}),
    };
  }

  return {
    effect: 'allow',
    sandboxed: true,
    escalations: [],
    reason: 'runs inside the sandbox boundary with no host-access need, auto-allowed',
  };
}
