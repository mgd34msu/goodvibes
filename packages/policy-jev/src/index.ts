import type { ApprovalScope, PermissionMode, RiskClass } from '@goodvibes/contracts';
import { ExposureTracker } from './exposure.ts';

export { createJudgmentPolicyEvaluator } from './jev-evaluator.ts';
export { ExposureTracker, type ConversationExposure } from './exposure.ts';
export {
  CREDENTIAL_SCOPE_DECLARATIONS,
  classifyCredentialScope,
  resolveEffectiveCredentialScope,
  type CredentialScopeClass,
  type CredentialScopeDeclaration,
} from './credential-scope.ts';

export interface PolicyRequest {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly mode: PermissionMode;
}

export type PolicyDecision =
  | { readonly action: 'allow'; readonly reason: string; readonly decidedBy: 'rule' | 'memory' | 'jev' }
  | { readonly action: 'deny'; readonly reason: string; readonly decidedBy: 'rule' | 'memory' | 'jev' }
  | { readonly action: 'ask'; readonly reason: string; readonly decidedBy: 'rule' | 'jev' };

/** Pluggable semantic Jev decision model port (used only when mode === 'jev-decides'). */
export interface JevEvaluator {
  evaluate(request: PolicyRequest): Promise<{ readonly verdict: 'allow' | 'deny' | 'ask'; readonly reason: string }>;
}

const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly label: string }> = [
  {
    re: /\brm\s+(?:(?:-[a-zA-Z]*[rR][a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*[rR])[a-zA-Z]*|(?:-(?:r|R)|--recursive)\s+(?:-f|--force)|(?:-f|--force)\s+(?:-(?:r|R)|--recursive))(?:\s+--)?\s+(?:\/|(?:~|\$HOME|\$\{HOME\}|\.\.)(?=$|[\s/;|&)]))/,
    label: 'recursive forced deletion outside workspace',
  },
  { re: /\bgit\s+push\b[^\n]*(?:--force|-f\b)/, label: 'force-pushing Git history' },
  { re: /\bgit\s+reset\s+--hard\b/, label: 'hard-resetting Git working tree' },
  { re: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash|zsh)\b/, label: 'piping remote script directly into shell' },
  { re: /\b(?:mkfs|dd\s+if=|shutdown|reboot|chmod\s+-R\s+777\s+\/)/, label: 'destructive system-level command' },
];

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\s/"'=<>(`;|&])\.ssh\/id_/,
  /(?:^|[\s/"'=<>(`;|&])\.aws\/credentials(?=$|[\s"';|&><)`*?[])/,
  /(?:^|[\s/"'=<>(`;|&])\.gnupg\//,
  /(?:^|[\s/"'=<>(`;|&])\.env(?:\.[a-zA-Z0-9_.-]*)?(?=$|[\s"';|&><)`*?[])/,
];

const SAFE_READ_ONLY_CMD_RE = /^(?:git\s+(?:status|diff|log|show|rev-parse)\b|git\s+branch(?:\s+(?:--list|--show-current|-a|--all|-r|--remotes|-v|-vv))?$|(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|uname|echo)\b)/;
const SHELL_METACHAR_RE = /[;&|><`$\\\r\n]/;
const UNSAFE_FIND_FLAG_RE = /\bfind\b[^\n]*\s(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b)/;
const UNSAFE_RG_FLAG_RE = /\brg\b[^\n]*\s--pre(?:-glob)?(?:=|\s|$)/;
const UNSAFE_GIT_FLAG_RE = /\bgit\b[^\n]*\s(?:--output(?:=|\s|$)|--ext-diff\b)/;

function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  const unquoted = trimmed.replace(/["']/g, '');
  for (const candidate of [trimmed, unquoted]) {
    if (UNSAFE_FIND_FLAG_RE.test(candidate)) return false;
    if (UNSAFE_RG_FLAG_RE.test(candidate)) return false;
    if (UNSAFE_GIT_FLAG_RE.test(candidate)) return false;
    if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(candidate))) return false;
  }
  return SAFE_READ_ONLY_CMD_RE.test(trimmed);
}

interface RememberedRule {
  readonly scope: ApprovalScope;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly action: 'allow' | 'deny';
}

export class PolicyGate {
  private readonly remembered: RememberedRule[] = [];
  private readonly jev?: JevEvaluator | undefined;
  readonly exposure: ExposureTracker;

  constructor(options?: { readonly jev?: JevEvaluator | undefined; readonly exposure?: ExposureTracker | undefined }) {
    this.jev = options?.jev;
    this.exposure = options?.exposure ?? new ExposureTracker();
  }

  remember(rule: {
    readonly scope: ApprovalScope;
    readonly sessionId?: string;
    readonly workspaceRoot?: string;
    readonly toolName: string;
    readonly action: 'allow' | 'deny';
  }): void {
    if (rule.scope === 'once') return;
    this.remembered.push(rule);
  }

  private matchMemory(req: PolicyRequest): RememberedRule | undefined {
    for (let i = this.remembered.length - 1; i >= 0; i -= 1) {
      const rule = this.remembered[i]!;
      if (rule.toolName !== req.toolName && rule.toolName !== '*') continue;
      if (rule.scope === 'always') return rule;
      if (rule.scope === 'workspace' && rule.workspaceRoot === req.workspaceRoot) return rule;
      if (rule.scope === 'session' && rule.sessionId === req.sessionId) return rule;
    }
    return undefined;
  }

  async evaluate(req: PolicyRequest): Promise<PolicyDecision> {
    // 1. Hard safety rail (applies BEFORE Plan mode too): destructive commands and
    // sensitive credential files are never auto-allowed (unless yolo).
    if (req.command) {
      const cmdVariants = [req.command, req.command.replace(/["']/g, '')];
      for (const { re, label } of DESTRUCTIVE_COMMAND_PATTERNS) {
        if (cmdVariants.some((c) => re.test(c))) {
          if (req.mode === 'yolo') {
            return { action: 'allow', reason: `Allowed in YOLO mode (${label}).`, decidedBy: 'rule' };
          }
          return { action: req.mode === 'plan' ? 'deny' : 'ask', reason: `Requires confirmation: ${label}.`, decidedBy: 'rule' };
        }
      }
    }

    const cmdVariantsForPaths = req.command !== undefined
      ? [req.command, req.command.replace(/["']/g, '')]
      : [];
    const touchesSensitivePath =
      req.targetPaths?.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)))
      || cmdVariantsForPaths.some((c) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(c)));
    if (touchesSensitivePath) {
      if (req.mode !== 'yolo') {
        return {
          action: req.mode === 'plan' ? 'deny' : 'ask',
          reason: 'Accessing a sensitive credential or key file requires approval.',
          decidedBy: 'rule',
        };
      }
    }

    // 2. Plan mode strictly permits safe read-only operations.
    if (req.mode === 'plan') {
      if (req.riskClass === 'read') {
        return { action: 'allow', reason: 'Read-only operation allowed in Plan mode.', decidedBy: 'rule' };
      }
      if (req.riskClass === 'exec' && req.command && isSafeReadOnlyShellCommand(req.command)) {
        return { action: 'allow', reason: 'Read-only inspection command allowed in Plan mode.', decidedBy: 'rule' };
      }
      return { action: 'deny', reason: `Tool "${req.toolName}" (${req.riskClass}) is blocked in Plan mode.`, decidedBy: 'rule' };
    }

    // 2b. Exposure tightening: a session that read untrusted outside content
    // (web fetch, inbound email) requires explicit owner confirmation on write/exec/network/admin
    // until a fresh explicit owner turn resets the window (unless yolo).
    if (
      req.mode !== 'yolo'
      && this.exposure.isExposed(req.sessionId)
      && (req.riskClass === 'write' || req.riskClass === 'exec' || req.riskClass === 'network' || req.riskClass === 'admin')
    ) {
      const origins = this.exposure.get(req.sessionId).map((e) => `${e.surface}:${e.origin}`).join(', ');
      return {
        action: 'ask',
        reason: `This conversation read untrusted external content (${origins}); confirm ${req.toolName}.`,
        decidedBy: 'rule',
      };
    }

    // 3. YOLO & Just-Vibes modes.
    if (req.mode === 'yolo') {
      return { action: 'allow', reason: 'Allowed in YOLO mode.', decidedBy: 'rule' };
    }
    if (req.mode === 'just-vibes') {
      if (req.riskClass === 'admin') {
        return { action: 'ask', reason: 'Admin action requires confirmation even in Just vibes mode.', decidedBy: 'rule' };
      }
      return { action: 'allow', reason: 'Workspace action allowed in Just vibes mode.', decidedBy: 'rule' };
    }

    // 4. Read-only tools are always low-risk when not touching sensitive paths.
    if (req.riskClass === 'read') {
      return { action: 'allow', reason: 'Safe read-only workspace operation.', decidedBy: 'rule' };
    }

    // 5. Remembered user approval rules.
    const mem = this.matchMemory(req);
    if (mem) {
      return { action: mem.action, reason: `Matched remembered ${mem.scope} decision for ${req.toolName}.`, decidedBy: 'memory' };
    }

    // 6. Ask mode asks the user directly.
    if (req.mode === 'ask') {
      return { action: 'ask', reason: `Confirm ${req.toolName} (${req.riskClass}).`, decidedBy: 'rule' };
    }

    // 7. Jev decides mode: safe read-only shell commands pass fast, otherwise consult semantic JevEvaluator (fail-ask).
    if (req.riskClass === 'exec' && req.command && isSafeReadOnlyShellCommand(req.command)) {
      return { action: 'allow', reason: 'Read-only inspection command approved by Jev fast-path.', decidedBy: 'rule' };
    }

    if (this.jev) {
      try {
        const res = await this.jev.evaluate(req);
        return { action: res.verdict, reason: res.reason, decidedBy: 'jev' };
      } catch {
        return { action: 'ask', reason: 'Jev evaluator unavailable; asking owner.', decidedBy: 'jev' };
      }
    }

    // Default safe fallback when no Jev model is wired: allow ordinary workspace writes, ask on exec/network/admin.
    if (req.riskClass === 'write') {
      return { action: 'allow', reason: 'Workspace file edit allowed by Jev policy.', decidedBy: 'jev' };
    }
    return { action: 'ask', reason: `Jev requests confirmation for ${req.toolName} (${req.riskClass}).`, decidedBy: 'jev' };
  }
}
