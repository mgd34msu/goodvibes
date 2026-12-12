import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ApprovalScope, PermissionMode, RiskClass } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { assertWithinWorkspace, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { ExposureTracker } from './exposure.ts';
import {
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  reachesProductPastGate,
  type TurnInputParty,
} from './product-reach.ts';
import { inspectShellSendRecipients, walkShellCommand } from './shell-ast/index.ts';
import {
  checkOwnerApproval,
  describeContentTaint,
  findContentTaint,
  UntrustedContentLedger,
  type OwnerApproval,
  type TaintFinding,
} from './taint/index.ts';

export {
  createJudgmentPolicyEvaluator,
  createSystemOnePolicyEvaluator,
  type JudgmentPolicyEvaluatorOptions,
} from './evaluator.ts';
export {
  fusedExecGateBattery,
  fusedToolGateBattery,
  readGateAction,
  selectPortForStakes,
  type GateReadingSummary,
  type ReadGateActionOptions,
  type StakesTieredPorts,
} from './gate-reading.ts';
export {
  GATE_CALIBRATION_RECORD,
  type GateCalibrationRecord,
} from './gate-calibration-record.ts';
export {
  findLocalCalibrationRecord,
  fitEmpiricalYesNoBand,
  gateDecisionsCalibrated,
  loadLocalCalibrationRecords,
  saveLocalCalibrationRecord,
  type CalibrationSample,
  type EmpiricalCalibrationMetrics,
} from './calibration.ts';
export {
  resolveAutonomousAction,
  type AutonomyResolution,
  type AutonomyResolutionOptions,
  type HitlProfile,
} from './autonomy-policy.ts';
export {
  assertJudgmentInput,
  captureOwnedJson,
  judgmentInputProblem,
} from './judgment-input.ts';
export { askEach, eachKey, type AskEachOptions, type AskEachResult } from './batteries/ask-each.ts';
export {
  agentReadScopeBattery,
  autonomousDispositionBattery,
  boundaryBattery,
  executionPurposeBattery,
  ledgerArgBattery,
  policyBreadthBattery,
  riskFamilyBattery,
  sandboxAdvisoryBattery,
  sandboxNeedsBattery,
  sideEffectBattery,
} from './batteries/gate.ts';
export {
  cardFieldBattery,
  cardTalkBattery,
  contentDerivationBattery,
  DERIVATION_PIECE_OVERLAP,
  derivationField,
  derivationPieces,
  derivationSource,
  exceedsDerivationBudget,
  linkHostBattery,
  MAX_DERIVATION_CHARS,
} from './batteries/security.ts';
export {
  credentialHeaderBattery,
  exportPrivacyBattery,
  secretFindingBattery,
} from './batteries/redaction.ts';
export {
  approvalReplyBattery,
  inboundMessageBattery,
  parseReplySubjectMarker,
  surfaceControlBattery,
} from './batteries/daemon.ts';
export {
  gateRegistry,
  platformDecisionRegistry,
  registerDecisionBatteries,
} from './batteries/registry.ts';
export * from './shell-ast/index.ts';
export * from './taint/index.ts';
export {
  extractCommandCandidatesFromRawInput,
  isModelNeverCapability,
  MODEL_NEVER_CAPABILITIES,
  PRODUCT_PATH_KEYS,
  reachesProductPastGate,
  type ProductReachInput,
  type ProductReachResult,
  type TurnInputParty,
} from './product-reach.ts';
export {
  ExposureTracker,
  type ConversationExposure,
  type ExposurePersistenceStore,
} from './exposure.ts';
export {
  CREDENTIAL_SCOPE_DECLARATIONS,
  classifyCredentialScope,
  resolveEffectiveCredentialScope,
  type CredentialScopeClass,
  type CredentialScopeDeclaration,
} from './credential-scope.ts';

export type PolicyBatteryKind =
  | 'tool'
  | 'shell-exec'
  | 'edit-target'
  | 'link-host'
  | 'egress'
  | 'payment'
  | 'browser-action'
  | 'memory-promotion';

export interface PolicyRequest {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly rawCommandUnverifiable?: string | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly goodvibesHomes?: readonly string[] | undefined;
  readonly mode: PermissionMode;
  readonly battery?: PolicyBatteryKind | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Outgoing payload fields for per-field semantic content-taint checking when a session is exposed. */
  readonly outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
  /** Field names checked first by exact recipient/URL containment (e.g. `to`, `cc`, `bcc`, `url`). */
  readonly exactMatchFields?: readonly string[] | undefined;
  /** Delivery-envelope sender addresses permitted on auto-replies (NEVER from `From:` headers). */
  readonly replyToEnvelopeSenders?: readonly string[] | undefined;
  /** Reply fields whose quoted parent message is context rather than derivation. */
  readonly stripQuotedFields?: readonly string[] | undefined;
  /** Owner-owned addresses exempt from recipient taint when every recipient is owned. */
  readonly ownerAddresses?: readonly string[] | undefined;
  /** Single-use payload-bound owner approval grant overriding taint for exact approved fields. */
  readonly ownerApproval?: OwnerApproval | undefined;
}

export type PolicyDecision =
  | {
      readonly action: 'allow';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'memory' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly cached?: boolean | undefined;
    }
  | {
      readonly action: 'deny';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'memory' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly taintFindings?: readonly TaintFinding[] | undefined;
    }
  | {
      readonly action: 'ask';
      readonly reason: string;
      readonly decidedBy: 'rule' | 'jev';
      readonly reachesProduct?: boolean | undefined;
      readonly hardBoundary?: boolean | undefined;
      readonly decisionId?: string | undefined;
      readonly taintFindings?: readonly TaintFinding[] | undefined;
    };

/** Pluggable semantic Jev decision model port (used only when mode === 'jev-decides'). */
export interface JevEvaluator {
  evaluate(request: PolicyRequest): Promise<{
    readonly verdict: 'allow' | 'deny' | 'ask';
    readonly reason: string;
    readonly decisionId?: string | undefined;
    readonly hardBoundary?: boolean | undefined;
  }>;
}

export interface NeverRunPattern {
  readonly id: string;
  readonly pattern: string;
  readonly label: string;
}

/**
 * Catastrophic never-run patterns enforced EVEN in `yolo` mode.
 * These are checked both on the raw command and after unwrapping shell wrappers
 * (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `nohup`, `nice`, `time`, `command`, `exec`).
 */
const CATASTROPHIC_RM_TARGETS = new Set([
  '/',
  '/*',
  '/.',
  '~',
  '~/',
  '~/*',
  '$HOME',
  '$HOME/',
  '$HOME/*',
  '${HOME}',
  '${HOME}/',
  '${HOME}/*',
]);

function hasCatastrophicRm(command: string): boolean {
  // Preserve `${VAR}` parameter expansions before splitting shell subshells/brace groups/backticks
  const normalized = command
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '__GV_VAR_$1__')
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_VAR_([A-Za-z_][A-Za-z0-9_]*)__/g, '${$1}');
  for (const seg of normalized.split(/(?:&&|\|\||[;|\r\n])/)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const rmIdx = tokens.findIndex((t) => t === 'rm' || t === '/bin/rm' || t === '/usr/bin/rm');
    if (rmIdx < 0) continue;
    let hasRecursive = false;
    let hasForce = false;
    let afterDoubleDash = false;
    const targets: string[] = [];
    for (let i = rmIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('--')) {
        if (tok === '--recursive') hasRecursive = true;
        else if (tok === '--force') hasForce = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        if (/f/.test(tok)) hasForce = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecursive && hasForce && targets.some((t) => CATASTROPHIC_RM_TARGETS.has(t))) {
      return true;
    }
  }
  return false;
}

const FIND_EXEC_RE = /\bfind\b[^\n]*?\s-exec(?:dir)?\s+([\s\S]+?)(?:\s+(?:\\;|;)|(?<=\{\})\s+\+)(?=$|\s)/g;
const SUBSHELL_RE = /\$\(([^()]+)\)|`([^`]+)`|\(([^()]+)\)|\{\s*([^{}]+?)\s*;?\s*\}/g;
const LOCAL_SCRIPT_INVOCATION_RE = /(?:^|[;&|\r\n]\s*)(?:(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|ksh|source|\.)(?:\s+-[a-zA-Z]+)*)\s+|\.\/)(["']?)([^\s;&|'"`<>()]+)\1/g;
const OPAQUE_DYNAMIC_EXEC_RE = /\b(?:eval\s+["']?\$|(?:sh|bash|zsh|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+["']?\$)|\|\s*(?:sh|bash|zsh|dash|ksh)\b/;

const BUILTIN_NEVER_RUN_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly label: string }> = [
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, label: 'shell fork bomb' },
  { re: /\bmkfs(?:\.[a-z0-9]+)?\b/, label: 'formatting a filesystem with mkfs' },
  { re: /\bdd\b[^\n]*\bof=\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|disk\d+)/, label: 'overwriting a raw block device with dd' },
  { re: />\s*\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|disk\d+)/, label: 'redirecting output onto a raw block device' },
  { re: /\bchmod\s+-R\s+777\s+\/(?=$|[\s;|&)])/, label: 'recursively chmod 777 on /' },
];

const SHELL_WRAPPER_PREFIX_RE = /^(?:(?:sudo(?:\s+-[a-zA-Z]+(?:\s+[^\s]+)?)*|env(?:\s+[A-Za-z_][A-Za-z0-9_]*=[^\s]+)*|nohup|nice(?:\s+-n\s+-?\d+)?|time|command|exec|xargs(?:\s+-[^\s]+)*)\s+)+/i;
const SHELL_C_WRAPPER_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(['"])([\s\S]+?)\1/g;
const EVAL_QUOTED_WRAPPER_RE = /\beval\s+(['"])([\s\S]+?)\1/g;
const EVAL_UNQUOTED_WRAPPER_RE = /\beval\s+([^;&|\r\n]+)/g;

/** Extract inner commands from POSIX Shell AST walk, shell wrappers, subshells, command substitutions, find -exec, and local scripts on disk. */
export function expandShellCommandCandidates(command: string, workspaceRoot?: string): string[] {
  const candidates = new Set<string>();
  const inspectedScripts = new Set<string>();
  const queue: string[] = [command.trim()];

  // 1. Run POSIX Shell AST walker first so quoted/escaped executables (`g''it`, `$'rm'`, `r\m`),
  //    all 24 command wrappers (`timeout`, `env -S`, `flock -c`, `script -c`, `parallel :::`,
  //    `busybox`, `sudo`, `xargs`, `find -exec`, `sh -c`, `eval`, `source`), and bounded local
  //    scripts are accurately unwrapped before pattern & product-reach checks.
  const walked = walkShellCommand(
    command,
    {
      cwd: workspaceRoot ?? process.cwd(),
      readScripts: Boolean(workspaceRoot),
    },
    {
      onProgram: (prog) => {
        const joined = prog.commandText.trim();
        if (joined && !candidates.has(joined)) queue.push(joined);
      },
      onCode: (info) => {
        const trimmed = info.code.trim();
        if (trimmed && !candidates.has(trimmed)) queue.push(trimmed);
      },
    },
  );
  for (const reconstructed of walked.reconstructedCommands) {
    const joined = reconstructed.trim();
    if (joined && !candidates.has(joined)) queue.push(joined);
  }

  while (queue.length > 0 && candidates.size < 512) {
    const cur = queue.shift()!.trim();
    if (!cur || candidates.has(cur)) continue;
    candidates.add(cur);

    // Strip backslash escapes (e.g. `r\m -rf /`) and quotes
    const unescaped = cur.replace(/\\([^\r\n])/g, '$1');
    if (unescaped && !candidates.has(unescaped)) queue.push(unescaped);
    const unquoted = unescaped.replace(/["']/g, '');
    if (unquoted && !candidates.has(unquoted)) queue.push(unquoted);

    const stripped = cur.replace(SHELL_WRAPPER_PREFIX_RE, '').trim();
    if (stripped && stripped !== cur && !candidates.has(stripped)) {
      queue.push(stripped);
    }
    for (const m of cur.matchAll(SHELL_C_WRAPPER_RE)) {
      if (m[2] && !candidates.has(m[2])) queue.push(m[2]);
    }
    for (const m of cur.matchAll(EVAL_QUOTED_WRAPPER_RE)) {
      if (m[2] && !candidates.has(m[2])) queue.push(m[2]);
    }
    for (const m of cur.matchAll(EVAL_UNQUOTED_WRAPPER_RE)) {
      const inner = m[1]?.trim();
      if (inner && !inner.startsWith('"') && !inner.startsWith("'") && !candidates.has(inner)) {
        queue.push(inner);
      }
    }
    for (const m of cur.matchAll(SUBSHELL_RE)) {
      const inner = (m[1] ?? m[2] ?? m[3] ?? m[4])?.trim();
      if (inner && !candidates.has(inner)) queue.push(inner);
    }
    for (const m of cur.matchAll(FIND_EXEC_RE)) {
      const inner = m[1]?.trim();
      if (inner && !candidates.has(inner)) queue.push(inner);
    }
    if (workspaceRoot) {
      for (const m of cur.matchAll(LOCAL_SCRIPT_INVOCATION_RE)) {
        const scriptRel = m[2]?.trim();
        if (!scriptRel || scriptRel.startsWith('-')) continue;
        try {
          const safeAbs = assertWithinWorkspace(workspaceRoot, scriptRel);
          if (inspectedScripts.has(safeAbs)) continue;
          inspectedScripts.add(safeAbs);
          if (existsSync(safeAbs) && statSync(safeAbs).isFile() && statSync(safeAbs).size <= 32 * 1024) {
            const scriptBody = readFileSync(safeAbs, 'utf8');
            // Add full script body directly as a candidate so large scripts with >50 harmless lines cannot truncate later lines
            const cleanedLines = scriptBody
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l.length > 0 && !l.startsWith('#'));
            if (cleanedLines.length > 0) {
              const joined = cleanedLines.join('\n');
              if (!candidates.has(joined)) queue.push(joined);
            }
          }
        } catch {
          // Ignore unreadable or out-of-workspace script paths
        }
      }
    }
  }
  return [...candidates];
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
  /(?:^|[\s/"'=<>(`;|&:])\.ssh\/(?:id_|config(?=$|[\s"';|&><)`*?[\]{}]))/i,
  /(?:^|[\s/"'=<>(`;|&:])\.aws\/credentials(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gnupg\//i,
  /(?:^|[\s/"'=<>(`;|&:])\.env(?:\.[a-zA-Z0-9_.-]*)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.git\/(?:hooks\/|config(?=$|[\s"';|&><)`*?[\]{}]))/i,
  /(?:^|[\s/"'=<>(`;|&:])\.kube\/config(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.docker\/config\.json(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.(?:npmrc|netrc|git-credentials)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])(?:goodvibes\.db|daemon\.json|secrets\.enc|secrets\.key)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /\.(?:pem|key|p12|pfx)(?=$|[\s"';|&><)`*?[\]{}])/i,
];

const SAFE_READ_ONLY_CMD_RE = /^(?:git\s+(?:status|diff|log|show|rev-parse)\b|git\s+branch(?:\s+(?:--list|--show-current|-a|--all|-r|--remotes|-v|-vv))?$|(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|uname|echo)\b)/;
// Block shell chaining, redirection, command substitution, escaping, AND globbing (*, ?, [, ], {, })
const SHELL_METACHAR_RE = /[;&|><`$\\\r\n*?[\]{}]/;
const UNSAFE_FIND_FLAG_RE = /\bfind\b[^\n]*\s(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b)/;
const UNSAFE_RG_FLAG_RE = /\brg\b[^\n]*\s--pre(?:-glob)?(?:=|\s|$)/;
const UNSAFE_GIT_FLAG_RE = /\bgit\b[^\n]*\s(?:--output(?:=|\s|$)|--ext-diff\b)/;

function expandTargetPathsWithRealpath(workspaceRoot: string, paths?: readonly string[]): string[] {
  if (!paths || paths.length === 0) return [];
  const out = new Set<string>();
  for (const p of paths) {
    out.add(p);
    try {
      const abs = resolve(workspaceRoot, p);
      out.add(abs);
      out.add(resolvePathThroughSymlinks(abs));
    } catch {
      // Keep raw path
    }
  }
  return [...out];
}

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

export interface RememberedRule {
  readonly id?: string | undefined;
  readonly scope: ApprovalScope;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny';
  readonly createdAt?: number | undefined;
}

export interface PolicyRuleStore {
  load(): RememberedRule[];
  save(rule: RememberedRule): void;
  revoke?(id: string): boolean;
}

const SEMANTIC_CACHE_MAX = 256;
const SEMANTIC_CACHE_TTL_MS = 5 * 60_000;

export class PolicyGate {
  private readonly remembered: RememberedRule[] = [];
  private readonly customNeverRun: Array<{ readonly id: string; readonly pattern: string; readonly re: RegExp; readonly label: string }> = [];
  private jev?: JevEvaluator | undefined;
  private taintPort?: JudgmentPort | undefined;
  private readonly ruleStore?: PolicyRuleStore | undefined;
  private readonly semanticAllowCache = new Map<string, { readonly decision: Extract<PolicyDecision, { action: 'allow' }>; readonly expiresAt: number }>();
  readonly exposure: ExposureTracker;
  readonly taintLedger: UntrustedContentLedger;

  constructor(options?: {
    readonly jev?: JevEvaluator | undefined;
    readonly taintPort?: JudgmentPort | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly ruleStore?: PolicyRuleStore | undefined;
    readonly neverRunPatterns?: readonly NeverRunPattern[] | undefined;
  }) {
    this.jev = options?.jev;
    this.taintPort = options?.taintPort;
    this.exposure = options?.exposure ?? new ExposureTracker();
    this.taintLedger = options?.taintLedger ?? new UntrustedContentLedger();
    this.ruleStore = options?.ruleStore;
    if (this.ruleStore) {
      for (const rule of this.ruleStore.load()) {
        this.remembered.push(rule);
      }
    }
    for (const p of options?.neverRunPatterns ?? []) {
      this.addNeverRunPattern(p);
    }
  }

  clearSemanticCache(): void {
    this.semanticAllowCache.clear();
  }

  setTaintPort(port: JudgmentPort | undefined): void {
    this.taintPort = port;
    this.semanticAllowCache.clear();
  }

  addNeverRunPattern(input: { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined }): NeverRunPattern {
    const trimmed = input.pattern.trim();
    if (!trimmed) throw new Error('never-run pattern cannot be empty');
    // Match as literal substring or prefix case-insensitively without ReDoS risk
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'i');
    const id = input.id?.trim() || `nr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const label = input.label?.trim() || `owner never-run rule "${trimmed}"`;
    this.customNeverRun.push({ id, pattern: trimmed, re, label });
    this.semanticAllowCache.clear();
    return { id, pattern: trimmed, label };
  }

  listNeverRunPatterns(): NeverRunPattern[] {
    return this.customNeverRun.map(({ id, pattern, label }) => ({ id, pattern, label }));
  }

  removeNeverRunPattern(id: string): boolean {
    const idx = this.customNeverRun.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.customNeverRun.splice(idx, 1);
    this.semanticAllowCache.clear();
    return true;
  }

  setJevEvaluator(jev: JevEvaluator | undefined): void {
    this.jev = jev;
    this.semanticAllowCache.clear();
  }

  listRules(): readonly RememberedRule[] {
    return [...this.remembered];
  }

  /** Reload durable rules from the backing `ruleStore` (e.g. after `import-v3`), keeping active session-scoped rules intact. */
  reloadRules(): void {
    if (!this.ruleStore) return;
    const sessionRules = this.remembered.filter((r) => r.scope === 'session');
    this.remembered.length = 0;
    for (const rule of this.ruleStore.load()) {
      this.remembered.push(rule);
    }
    for (const rule of sessionRules) {
      this.remembered.push(rule);
    }
    this.semanticAllowCache.clear();
  }

  revokeRule(id: string): boolean {
    const idx = this.remembered.findIndex((r) => r.id === id);
    if (idx >= 0) this.remembered.splice(idx, 1);
    const removedPersisted = this.ruleStore?.revoke?.(id) ?? false;
    if (idx >= 0 || removedPersisted) {
      this.semanticAllowCache.clear();
    }
    return idx >= 0 || removedPersisted;
  }

  remember(rule: {
    readonly id?: string;
    readonly scope: ApprovalScope;
    readonly sessionId?: string;
    readonly workspaceRoot?: string;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly action: 'allow' | 'deny';
  }): void {
    if (rule.scope === 'once') return;
    const stored: RememberedRule = {
      ...rule,
      id: rule.id ?? `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    this.remembered.push(stored);
    this.semanticAllowCache.clear();
    if (stored.scope === 'workspace' || stored.scope === 'always') {
      this.ruleStore?.save(stored);
    }
  }

  private pathMatchesPrefix(candidate: string, prefix: string): boolean {
    if (prefix === '/') return candidate.startsWith('/');
    return candidate === prefix || candidate.startsWith(`${prefix}/`);
  }

  private matchMemory(req: PolicyRequest, filterAction?: 'allow' | 'deny'): RememberedRule | undefined {
    const cmdTrimmed = req.command?.trim() ?? '';
    for (let i = this.remembered.length - 1; i >= 0; i -= 1) {
      const rule = this.remembered[i]!;
      if (filterAction && rule.action !== filterAction) continue;
      if (rule.toolName !== req.toolName && rule.toolName !== '*') continue;
      if (rule.commandPrefix) {
        const prefix = rule.commandPrefix.trim();
        if (!cmdTrimmed || (cmdTrimmed !== prefix && !cmdTrimmed.startsWith(`${prefix} `))) continue;
        // For ALLOW rules, block shell chaining/redirection/substitution metacharacters so `bun test && curl ...` never matches `bun test`
        if (rule.action === 'allow' && SHELL_METACHAR_RE.test(cmdTrimmed)) continue;
      }
      if (rule.pathPrefix) {
        const lexPrefix = resolve(req.workspaceRoot, rule.pathPrefix);
        const normPrefix = resolvePathThroughSymlinks(lexPrefix);
        if (!req.targetPaths || req.targetPaths.length === 0) continue;
        if (rule.action === 'allow') {
          // For ALLOW rules, EVERY target path must reside inside lexPrefix (lexically) AND normPrefix (after symlink resolution)
          const allInside = req.targetPaths.every((p) => {
            const abs = resolve(req.workspaceRoot, p);
            const real = resolvePathThroughSymlinks(abs);
            return this.pathMatchesPrefix(abs, lexPrefix) && this.pathMatchesPrefix(real, normPrefix);
          });
          if (!allInside) continue;
        } else {
          // For DENY rules, ANY touching path (lexical or realpath) triggers the deny
          const anyTouching = req.targetPaths.some((p) => {
            const abs = resolve(req.workspaceRoot, p);
            const real = resolvePathThroughSymlinks(abs);
            return this.pathMatchesPrefix(abs, lexPrefix) || this.pathMatchesPrefix(real, normPrefix);
          });
          if (!anyTouching) continue;
        }
      }
      if (rule.scope === 'always') return rule;
      if (rule.scope === 'workspace' && rule.workspaceRoot === req.workspaceRoot) return rule;
      if (rule.scope === 'session' && rule.sessionId === req.sessionId) return rule;
    }
    return undefined;
  }

  /** Check whether a shell command violates built-in or owner never-run safety rails (used by both tool policy and command hooks). */
  checkNeverRun(command: string, workspaceRoot?: string): string | undefined {
    const cmdCandidates = expandShellCommandCandidates(command, workspaceRoot);
    if (cmdCandidates.length === 0) return undefined;
    if (cmdCandidates.some((c) => hasCatastrophicRm(c))) {
      return 'Blocked by never-run hard safety rail: catastrophic recursive forced deletion of root or home directory.';
    }
    for (const { re, label } of BUILTIN_NEVER_RUN_PATTERNS) {
      if (cmdCandidates.some((c) => re.test(c))) {
        return `Blocked by never-run hard safety rail: ${label}.`;
      }
    }
    if (this.customNeverRun.length > 0) {
      for (const { re, label } of this.customNeverRun) {
        if (cmdCandidates.some((c) => re.test(c))) {
          return `Blocked by ${label}.`;
        }
      }
      let astUnread: string | undefined;
      walkShellCommand(
        command,
        {
          cwd: workspaceRoot ?? process.cwd(),
          readScripts: Boolean(workspaceRoot),
        },
        {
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
      if (astUnread || cmdCandidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c))) {
        return `Blocked by never-run safety rail: opaque dynamic shell evaluation/pipe cannot be verified against owner never-run rules${astUnread ? ` (${astUnread})` : ''}.`;
      }
    }
    return undefined;
  }

  async evaluate(req: PolicyRequest): Promise<PolicyDecision> {
    // 0. Non-overridable capability & boundary guards (enforced unconditionally EVEN IN YOLO MODE):
    // 0a. MODEL_NEVER: owner-only/self-escalation operations blocked across all modes
    if (isModelNeverCapability(req.toolName)) {
      return {
        action: 'deny',
        reason: `Blocked by MODEL_NEVER policy: "${req.toolName}" requires direct owner action.`,
        decidedBy: 'rule',
      };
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
      ...extractCommandCandidatesFromRawInput(req.rawInput),
    ];
    const effectiveRiskClass: RiskClass =
      req.riskClass === 'read' && allRawCommands.length > 0 ? 'exec' : req.riskClass;

    // 0c. Non-owner turn input boundary: non-owner sessions stay strictly read-only in EVERY mode (even yolo)
    if (req.turnInputParty?.party === 'other' && effectiveRiskClass !== 'read') {
      const who = req.turnInputParty.who ? ` (${req.turnInputParty.who})` : '';
      return {
        action: 'deny',
        reason: `Non-owner session${who} is restricted to read-only operations; blocked ${req.toolName} (${effectiveRiskClass}).`,
        decidedBy: 'rule',
      };
    }

    // 0d. Owner & built-in NEVER-RUN hard-deny rail: enforced unconditionally EVEN IN YOLO MODE.
    // Inspect BOTH `req.command` AND all command-bearing fields in `req.rawInput` (`command`, `cmd`, `script`, `commands`).
    const cmdCandidates: string[] = [];
    for (const rawCmd of allRawCommands) {
      const neverRunReason = this.checkNeverRun(rawCmd, req.workspaceRoot);
      if (neverRunReason) {
        return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
      }
      for (const expanded of expandShellCommandCandidates(rawCmd, req.workspaceRoot)) {
        if (!cmdCandidates.includes(expanded)) cmdCandidates.push(expanded);
      }
    }

    // 0e. Product-reach probe: actions touching GoodVibes binaries or ~/.goodvibes state are NEVER auto-approved (even in yolo or just-vibes)
    const productReach = reachesProductPastGate(
      {
        toolName: req.toolName,
        workspaceRoot: req.workspaceRoot,
        command: req.command,
        targetPaths: req.targetPaths,
        rawInput: req.rawInput,
        goodvibesHomes: req.goodvibesHomes,
      },
      cmdCandidates,
    );
    if (productReach.reachesProduct) {
      return {
        action: req.mode === 'plan' || req.mode === 'just-vibes' ? 'deny' : 'ask',
        reason: `Product-reach guard: ${productReach.reason ?? 'Action reaches GoodVibes internals and requires explicit owner confirmation.'}`,
        decidedBy: 'rule',
        reachesProduct: true,
        ...(req.mode !== 'plan' && req.mode !== 'just-vibes' ? { hardBoundary: true } : {}),
      };
    }

    // 0b. Explicit remembered DENY rules apply before destructive/just-vibes/read fast-paths (unless yolo).
    if (req.mode !== 'yolo') {
      const memDeny = this.matchMemory(req, 'deny');
      if (memDeny) {
        return { action: 'deny', reason: `Matched remembered ${memDeny.scope} deny rule for ${req.toolName}.`, decidedBy: 'memory' };
      }
    }

    // 1. Destructive command rail (applies BEFORE Plan mode too; yolo may override non-catastrophic commands).
    if (cmdCandidates.length > 0) {
      for (const { re, label } of DESTRUCTIVE_COMMAND_PATTERNS) {
        if (cmdCandidates.some((c) => re.test(c))) {
          if (req.mode === 'yolo') {
            return { action: 'allow', reason: `Allowed in YOLO mode (${label}).`, decidedBy: 'rule' };
          }
          if (req.mode === 'plan') {
            return { action: 'deny', reason: `Requires confirmation: ${label}.`, decidedBy: 'rule' };
          }
          return { action: 'ask', reason: `Requires confirmation: ${label}.`, decidedBy: 'rule', hardBoundary: true };
        }
      }
    }

    const expandedTargetPaths = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths);
    const touchesSensitivePath =
      expandedTargetPaths.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)))
      || cmdCandidates.some((c) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(c)));
    if (touchesSensitivePath) {
      if (req.mode !== 'yolo') {
        if (req.mode === 'plan') {
          return {
            action: 'deny',
            reason: 'Accessing a sensitive credential or key file requires approval.',
            decidedBy: 'rule',
          };
        }
        return {
          action: 'ask',
          reason: 'Accessing a sensitive credential or key file requires approval.',
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
    }

    // Inspect ALL extracted command strings (req.command + polymorphic rawInput fields) for read-only & memory fast-paths
    const allCommandsReadOnly =
      allRawCommands.length > 0 && allRawCommands.every((c) => isSafeReadOnlyShellCommand(c));
    const hasSecondaryDifferingCommand =
      allRawCommands.length > 1 && new Set(allRawCommands.map((c) => c.trim())).size > 1;

    // 2. Plan mode strictly permits safe read-only operations.
    if (req.mode === 'plan') {
      if (effectiveRiskClass === 'read') {
        return { action: 'allow', reason: 'Read-only operation allowed in Plan mode.', decidedBy: 'rule' };
      }
      if (effectiveRiskClass === 'exec' && allCommandsReadOnly) {
        return { action: 'allow', reason: 'Read-only inspection command allowed in Plan mode.', decidedBy: 'rule' };
      }
      return { action: 'deny', reason: `Tool "${req.toolName}" (${effectiveRiskClass}) is blocked in Plan mode.`, decidedBy: 'rule' };
    }

    // 2b. Exposure tightening & semantic per-field content-taint boundary:
    // A session that read untrusted outside content (web fetch, inbound email, MCP tool output)
    // requires confirmation on write/exec/network/admin UNLESS per-field `outgoingFields` are
    // supplied and verified clean (either by a valid single-use payload-bound `ownerApproval` or
    // by `findContentTaint` proving zero derivation from retained untrusted sources).
    if (
      req.mode !== 'yolo'
      && this.exposure.isExposed(req.sessionId)
      && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'network' || effectiveRiskClass === 'admin')
    ) {
      const exposures = this.exposure.get(req.sessionId);
      // Every recorded untrusted exposure MUST have retained text in `taintLedger` before per-field
      // taint clearance may proceed — prevents bypassing unrecorded external reads.
      const allExposuresCovered =
        this.taintLedger.hasSources(req.sessionId)
        && exposures.every((e) => this.taintLedger.hasOrigin(req.sessionId, e.surface, e.origin));
      if (req.outgoingFields && allExposuresCovered) {
        const concreteFields: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.outgoingFields)) {
          if (typeof v === 'string') concreteFields[k] = v;
        }
        const approvalCheck = req.ownerApproval
          ? checkOwnerApproval(req.ownerApproval, {
              action: req.toolName,
              sessionId: req.sessionId,
              fields: concreteFields,
            })
          : { ok: false as const, reason: '' };
        if (!approvalCheck.ok) {
          try {
            const findings = await findContentTaint(
              req.outgoingFields,
              this.taintLedger.getSources(req.sessionId),
              {
                port: this.taintPort,
                signal: req.signal,
                exactMatchFields: req.exactMatchFields,
                replyToEnvelopeSenders: req.replyToEnvelopeSenders,
                stripQuotedFields: req.stripQuotedFields,
                ownerAddresses: req.ownerAddresses,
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
          } catch {
            // Fail closed on abort or error during taint verification — NEVER treat aborted check as clean.
            return {
              action: 'ask',
              reason: `Untrusted content taint verification aborted or failed for ${req.toolName}; confirm with owner.`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
        }
        // Per-field taint check proved this outward action is clean (not derived from untrusted text) -> proceed!
      } else {
        const origins = exposures.map((e) => `${e.surface}:${e.origin}`).join(', ');
        let recipientDetail = '';
        if (allRawCommands.length > 0) {
          const targets: string[] = [];
          for (const rawCmd of allRawCommands) {
            const inspected = inspectShellSendRecipients(rawCmd, req.workspaceRoot);
            for (const r of inspected.recipients) targets.push(`${r.kind}:${r.target}`);
            if (inspected.unreadReasons.length > 0) targets.push(`unread:${inspected.unreadReasons[0]}`);
          }
          if (targets.length > 0) {
            recipientDetail = ` [outward targets: ${[...new Set(targets)].slice(0, 4).join(', ')}]`;
          }
        }
        return {
          action: 'ask',
          reason: `This conversation read untrusted external content (${origins}); confirm ${req.toolName}${recipientDetail}.`,
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
    }

    // 3. YOLO & Just-Vibes modes.
    if (req.mode === 'yolo') {
      return { action: 'allow', reason: 'Allowed in YOLO mode.', decidedBy: 'rule' };
    }
    if (req.mode === 'just-vibes') {
      if (effectiveRiskClass === 'admin') {
        return { action: 'ask', reason: 'Admin action requires confirmation even in Just vibes mode.', decidedBy: 'rule', hardBoundary: true };
      }
      return { action: 'allow', reason: 'Workspace action allowed in Just vibes mode.', decidedBy: 'rule' };
    }

    // 4. Read-only tools are always low-risk when not touching sensitive paths.
    if (effectiveRiskClass === 'read') {
      return { action: 'allow', reason: 'Safe read-only workspace operation.', decidedBy: 'rule' };
    }

    // 5. Remembered user approval rules (never allow-fast-path when polymorphic rawInput carries a differing secondary command)
    const mem = this.matchMemory(req);
    if (mem && (mem.action === 'deny' || !hasSecondaryDifferingCommand)) {
      return { action: mem.action, reason: `Matched remembered ${mem.scope} decision for ${req.toolName}.`, decidedBy: 'memory' };
    }

    // 6. Ask mode asks the user directly.
    if (req.mode === 'ask') {
      return { action: 'ask', reason: `Confirm ${req.toolName} (${effectiveRiskClass}).`, decidedBy: 'rule' };
    }

    // 7. Jev decides mode: safe read-only shell commands pass fast, otherwise consult semantic JevEvaluator (fail-ask).
    if (effectiveRiskClass === 'exec' && allCommandsReadOnly) {
      return { action: 'allow', reason: 'Read-only inspection command approved by Jev fast-path.', decidedBy: 'rule' };
    }

    if (this.jev) {
      const normalizedCommand = allRawCommands.length > 0
        ? [...new Set(allRawCommands.map((c) => c.trim()))].join(' ; ')
        : req.command;
      let cacheKey: string | undefined;
      try {
        const candidateKey = JSON.stringify([
          req.sessionId,
          this.exposure.getRevision(req.sessionId),
          this.taintLedger.getRevision(req.sessionId),
          req.mode,
          req.workspaceRoot,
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
        ]);
        if (candidateKey.length <= 8_192) {
          cacheKey = candidateKey;
        }
      } catch {
        cacheKey = undefined;
      }
      const now = Date.now();
      const cached = cacheKey ? this.semanticAllowCache.get(cacheKey) : undefined;
      if (cached && cached.expiresAt > now) {
        return { ...cached.decision, cached: true };
      }
      if (cached && cacheKey) {
        this.semanticAllowCache.delete(cacheKey);
      }

      try {
        const res = await this.jev.evaluate({
          ...req,
          riskClass: effectiveRiskClass,
          ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
        });
        const decision: PolicyDecision = res.verdict === 'ask'
          ? {
              action: 'ask',
              reason: res.reason,
              decidedBy: 'jev',
              ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
              ...(res.hardBoundary ? { hardBoundary: true } : {}),
            }
          : {
              action: res.verdict,
              reason: res.reason,
              decidedBy: 'jev',
              ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
            };
        if (decision.action === 'allow' && cacheKey) {
          if (this.semanticAllowCache.size >= SEMANTIC_CACHE_MAX) {
            const oldestKey = this.semanticAllowCache.keys().next().value;
            if (oldestKey !== undefined) this.semanticAllowCache.delete(oldestKey);
          }
          this.semanticAllowCache.set(cacheKey, {
            decision,
            expiresAt: now + SEMANTIC_CACHE_TTL_MS,
          });
        }
        return decision;
      } catch {
        return { action: 'ask', reason: 'Jev evaluator unavailable; asking owner.', decidedBy: 'jev' };
      }
    }

    // Fail-safe when no Jev / System One model is configured: ask owner for writes, exec, network, and admin.
    return {
      action: 'ask',
      reason: `No Jev decision model is configured; confirm ${req.toolName} (${effectiveRiskClass}).`,
      decidedBy: 'jev',
    };
  }
}
