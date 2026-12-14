import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { ApprovalScope, PermissionMode, RiskClass } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { assertWithinWorkspace, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { ExposureTracker } from './exposure.ts';
import { describeModelUnavailableReason } from './gate-reading.ts';
import {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  isModelNeverCapability,
  normalizeCandidatePath,
  reachesProductPastGate,
  type TurnInputParty,
} from './product-reach.ts';
import {
  parseSearchPath,
  writesRunByItself,
} from './run-by-itself.ts';
import { inspectShellSendRecipients, walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import {
  checkOwnerApproval,
  describeContentTaint,
  findContentTaint,
  UntrustedContentLedger,
  type OwnerApproval,
  type TaintFinding,
} from './taint/index.ts';

export {
  bundledPublicSuffixRules,
  isPublicSuffix,
  registrableDomain,
  sameRegistrableDomain,
  type BundledPublicSuffixRules,
  type BundledPublicSuffixSnapshot,
} from '@goodvibes/sandbox';
export {
  createJudgmentPolicyEvaluator,
  createSystemOnePolicyEvaluator,
  type JudgmentPolicyEvaluatorOptions,
} from './evaluator.ts';
export {
  describeModelUnavailableReason,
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
  credentialKeyBattery,
  DERIVATION_PIECE_OVERLAP,
  derivationField,
  derivationPieces,
  derivationSource,
  exceedsDerivationBudget,
  linkHostBattery,
  MAX_DERIVATION_CHARS,
  researchReferenceParameterRoleBattery,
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
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  isModelNeverCapability,
  MODEL_NEVER_CAPABILITIES,
  normalizeCandidatePath,
  PRODUCT_PATH_KEYS,
  reachesProductPastGate,
  type ProductReachInput,
  type ProductReachResult,
  type TurnInputParty,
} from './product-reach.ts';
export {
  parseSearchPath,
  pathRunsByItself,
  writesRunByItself,
} from './run-by-itself.ts';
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
  readonly sandboxed?: boolean | undefined;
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
      readonly fallbackAutonomyLevel?: 'low' | undefined;
      readonly modelUnavailableReason?: string | undefined;
    };

/** Pluggable semantic Jev decision model port (used only when mode === 'jev-decides'). */
export interface JevEvaluator {
  evaluate(request: PolicyRequest): Promise<{
    readonly verdict: 'allow' | 'deny' | 'ask';
    readonly reason: string;
    readonly decisionId?: string | undefined;
    readonly hardBoundary?: boolean | undefined;
    readonly fallbackAutonomyLevel?: 'low' | undefined;
    readonly modelUnavailableReason?: string | undefined;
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

function isCatastrophicRmTargetPath(rawTarget: string, cwd: string, homeDir: string): boolean {
  const cleaned = rawTarget.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  if (CATASTROPHIC_RM_TARGETS.has(cleaned)) return true;
  // Normalize `~`, `$HOME`, `${HOME}`, trailing wildcards (`/*`, `/*/`, `/**`, `/**/`, `*`, `*/`, `**`),
  // and resolve relative paths against walked `cwd`.
  let candidate = cleaned;
  const hadWildcard = /^(?:\*+\/*)+$/.test(candidate) || /(?:\/+\*+)+\/*$/.test(candidate);
  if (/^(?:\*+\/*)+$/.test(candidate)) {
    candidate = cwd;
  } else if (/(?:\/+\*+)+\/*$/.test(candidate)) {
    candidate = candidate.replace(/(?:\/+\*+)+\/*$/, '') || '/';
  }
  if (candidate === '~' || candidate === '$HOME' || candidate === '${HOME}') {
    candidate = homeDir;
  } else if (candidate.startsWith('~/')) {
    candidate = resolve(homeDir, candidate.slice(2));
  } else if (candidate.startsWith('$HOME/')) {
    candidate = resolve(homeDir, candidate.slice(6));
  } else if (candidate.startsWith('${HOME}/')) {
    candidate = resolve(homeDir, candidate.slice(8));
  } else {
    candidate = resolve(cwd, candidate);
  }
  const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  const normHome = homeDir.length > 1 ? homeDir.replace(/\/+$/, '') : homeDir;
  const isHomeOrAncestor = norm === normHome || (norm.length > 1 && normHome.startsWith(`${norm}/`));
  if (norm === '/' || isHomeOrAncestor) return true;
  if (hadWildcard && (norm === '/' || isHomeOrAncestor)) return true;
  return false;
}

function hasCatastrophicRmInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedValues = new Map<string, string[]>();
  for (const rawAssign of assignments) {
    const eq = rawAssign.indexOf('=');
    if (eq <= 0) continue;
    const varName = rawAssign.slice(0, eq).replace(/\+$/, '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) continue;
    const val = rawAssign.slice(eq + 1);
    const list = assignedValues.get(varName);
    if (list) list.push(val);
    else assignedValues.set(varName, [val]);
  }
  const expandAssignedTarget = (rawTarget: string): string[] => {
    const out = [rawTarget];
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(.*)$/.exec(rawTarget);
    if (m) {
      const varName = (m[1] ?? m[2])!;
      const suffix = m[3] ?? '';
      const vals = assignedValues.get(varName);
      if (vals) {
        for (const v of vals) {
          out.push(`${v}${suffix}`);
        }
      }
    }
    return out;
  };
  for (const prog of programs) {
    if (prog.program !== 'rm') continue;
    let hasRecursive = false;
    let hasForce = false;
    let afterDoubleDash = false;
    const targets: Array<{ readonly value: string; readonly built: boolean }> = [];
    for (let idx = 0; idx < prog.args.length; idx += 1) {
      const tok = prog.args[idx]!;
      const built = prog.words[idx + 1]?.built ?? false;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('--')) {
        if (tok === '--recursive') hasRecursive = true;
        if (tok === '--force') hasForce = true;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        if (tok.includes('f')) hasForce = true;
        continue;
      }
      targets.push({ value: tok, built });
    }
    if (
      hasRecursive
      && targets.some((t) =>
        expandAssignedTarget(t.value).some((cand) => isCatastrophicRmTargetPath(cand, prog.cwd || defaultCwd, homeDir)),
      )
    ) {
      return true;
    }
    if (
      prog.cwdOpaque === true
      && hasRecursive
      && hasForce
      && targets.some((t) => {
        const cleaned = t.value.trim().replace(/^["']|["']$/g, '');
        return Boolean(cleaned) && (t.built || !cleaned.startsWith('/') || /[*?[{]/.test(cleaned));
      })
    ) {
      return true;
    }
  }
  return false;
}

function hasCatastrophicRm(command: string, defaultCwd = process.cwd()): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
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
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-') && tok.length > 1) {
        if (/[rR]/.test(tok)) hasRecursive = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecursive && targets.some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
      return true;
    }
  }
  return false;
}

const RAW_BLOCK_DEVICE_PATH_RE = /^\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+)$/;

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
    const match = /^([augo]*)((?:[+=-][rwxXst]*)+)$/.exec(clause);
    if (!match) return null;
    const who = match[1]!;
    const opsSpec = match[2]!;
    const affectsAll = who === '' || who.includes('a');
    const targets: Array<'u' | 'g' | 'o'> = affectsAll
      ? ['u', 'g', 'o']
      : (['u', 'g', 'o'] as const).filter((c) => who.includes(c));
    const affectsOwner = affectsAll || who.includes('u');

    const opMatches = [...opsSpec.matchAll(/([+=-])([rwxXst]*)/g)];
    if (opMatches.length === 0) return null;
    for (const opMatch of opMatches) {
      const op = opMatch[1]!;
      const perms = opMatch[2]!;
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

function hasCatastrophicChmod(command: string, defaultCwd = process.cwd()): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const normalized = command
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '__GV_VAR_$1__')
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_VAR_([A-Za-z_][A-Za-z0-9_]*)__/g, '${$1}');
  for (const seg of normalized.split(/(?:&&|\|\||[;|\r\n])/)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const chmodIdx = tokens.findIndex((t) => t === 'chmod' || t === '/bin/chmod' || t === '/usr/bin/chmod');
    if (chmodIdx < 0) continue;
    let recursive = false;
    let afterDash = false;
    const positionals: string[] = [];
    for (let i = chmodIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDash && tok === '--') { afterDash = true; continue; }
      if (!afterDash && tok.startsWith('--')) {
        if (tok === '--recursive') recursive = true;
        continue;
      }
      if (!afterDash && tok.startsWith('-') && tok.length > 1) {
        if (
          positionals.length === 0
          && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXst]+(?:,.*)?$/.test(tok))
        ) {
          positionals.push(tok);
          continue;
        }
        if (tok.includes('R')) recursive = true;
        continue;
      }
      positionals.push(tok);
    }
    if (recursive && positionals.length >= 2) {
      const modeKind = isCatastrophicChmodMode(positionals[0]!);
      if (modeKind && positionals.slice(1).some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
        return modeKind === 'world-writable'
          ? 'recursively making / or home directory world-writable with chmod'
          : 'recursively wiping permissions on / or home directory with chmod';
      }
    }
  }
  return undefined;
}

function hasCatastrophicSystemOpInPrograms(programs: readonly WalkedProgram[], defaultCwd: string): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  for (const prog of programs) {
    const p = prog.program;
    const cwd = prog.cwd || defaultCwd;
    // Check output redirections onto raw block devices (`> /dev/sda`, `>| /dev/sda`, `>> /dev/mmcblk0`, `&> /dev/nvme0n1`, `>& /dev/sda`)
    for (const r of prog.redirects) {
      const op = r.operator.replace(/^\d+/, '');
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !/^\d/.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        const target = resolve(cwd, r.target.value);
        if (RAW_BLOCK_DEVICE_PATH_RE.test(target)) {
          return 'redirecting output onto a raw block device';
        }
      }
    }
    if (p === 'chmod') {
      let recursive = false;
      let afterDash = false;
      const positionals: string[] = [];
      for (const tok of prog.args) {
        if (!afterDash && tok === '--') { afterDash = true; continue; }
        if (!afterDash && tok.startsWith('--')) {
          if (tok === '--recursive') recursive = true;
          continue;
        }
        if (!afterDash && tok.startsWith('-') && tok.length > 1) {
          if (
            positionals.length === 0
            && (isCatastrophicChmodMode(tok) !== null || /^-[rwxXst]+(?:,.*)?$/.test(tok))
          ) {
            positionals.push(tok);
            continue;
          }
          if (tok.includes('R')) recursive = true;
          continue;
        }
        positionals.push(tok);
      }
      if (recursive && positionals.length >= 2) {
        const modeKind = isCatastrophicChmodMode(positionals[0]!);
        if (modeKind && positionals.slice(1).some((t) => isCatastrophicRmTargetPath(t, cwd, homeDir))) {
          return modeKind === 'world-writable'
            ? 'recursively making / or home directory world-writable with chmod'
            : 'recursively wiping permissions on / or home directory with chmod';
        }
      }
    }
    if (p === 'tee') {
      let afterDash = false;
      for (const tok of prog.args) {
        if (!afterDash && tok === '--') { afterDash = true; continue; }
        if (!afterDash && tok.startsWith('-') && tok.length > 1) continue;
        if (RAW_BLOCK_DEVICE_PATH_RE.test(resolve(cwd, tok))) {
          return 'writing directly to a raw block device with tee';
        }
      }
    }
    if (p === 'dd') {
      for (const tok of prog.args) {
        if (tok.startsWith('of=')) {
          const target = resolve(cwd, tok.slice(3));
          if (RAW_BLOCK_DEVICE_PATH_RE.test(target)) {
            return 'overwriting a raw block device with dd';
          }
        }
      }
    }
    if (p === 'find') {
      const CATASTROPHIC_FIND_SYSTEM_DIRS = new Set([
        '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/var', '/opt', '/root',
        '/System', '/Library', '/Applications', '/private/etc', '/private/var', '/dev', '/proc', '/sys',
      ]);
      const FIND_VALUE_PREDS = new Set([
        '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
        '-regex', '-iregex', '-printf', '-fprintf', '-fprint', '-fprint0', '-fls', '-type',
        '-xtype', '-perm', '-user', '-group', '-uid', '-gid', '-size', '-mtime', '-atime',
        '-ctime', '-mmin', '-amin', '-cmin', '-newer', '-anewer', '-cnewer', '-samefile',
        '-inum', '-links', '-maxdepth', '-mindepth', '-fstype', '-context', '-files0-from',
      ]);
      let fi = 0;
      while (fi < prog.args.length) {
        const tok = prog.args[fi]!;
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
      while (fi < prog.args.length) {
        const tok = prog.args[fi]!;
        if (tok.startsWith('-') || tok === '!' || tok === '(' || tok === ')' || tok === ',') {
          break;
        }
        startPoints.push({ value: tok, built: prog.words[fi + 1]?.built ?? false });
        fi += 1;
      }
      if (startPoints.length === 0) {
        startPoints.push({ value: '.', built: false });
      }
      let hasDeleteAction = false;
      for (; fi < prog.args.length; fi += 1) {
        const tok = prog.args[fi]!;
        if (tok === '-delete') {
          hasDeleteAction = true;
          break;
        }
        if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
          while (fi + 1 < prog.args.length) {
            fi += 1;
            const execTok = prog.args[fi]!;
            if (execTok === ';' || execTok === '+') break;
          }
          continue;
        }
        if (FIND_VALUE_PREDS.has(tok)) {
          fi += 1;
        }
      }
      if (hasDeleteAction) {
        for (const sp of startPoints) {
          if (isCatastrophicRmTargetPath(sp.value, cwd, homeDir)) {
            return 'recursively deleting files under root, home, or a system directory with find -delete';
          }
          const cleaned = sp.value.trim().replace(/^["']|["']$/g, '');
          if (prog.cwdOpaque === true && cleaned && (sp.built || !cleaned.startsWith('/'))) {
            return 'recursively deleting files under an opaque working directory with find -delete';
          }
          const resolvedSp = normalizeCandidatePath(cleaned, cwd, homeDir) ?? resolve(cwd, cleaned);
          const normSp = resolvedSp.length > 1 ? resolvedSp.replace(/\/+$/, '') : resolvedSp;
          let realSp = normSp;
          try {
            realSp = resolvePathThroughSymlinks(normSp);
          } catch {
            // keep lexical path
          }
          if (CATASTROPHIC_FIND_SYSTEM_DIRS.has(normSp) || CATASTROPHIC_FIND_SYSTEM_DIRS.has(realSp)) {
            return 'recursively deleting files under root, home, or a system directory with find -delete';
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
const UNRECOVERABLE_DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'cockroach', 'mongo', 'mongosh', 'redis-cli', 'duckdb',
]);
const UNRECOVERABLE_DB_RE = /\b(?:drop\s+(?:table|database|schema|collection|index|view)|truncate\s+(?:table\s+)?[`"\w]|flushall|flushdb|dropdatabase\s*\(|\.drop\s*\()/i;
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
]);
const CONTAINER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-c', '-H', '-l',
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--transient-store', '--url', '--volumepath',
]);

/**
 * Deterministic AST unrecoverable-deletion rail (lifted from v3 `platform/gate/unrecoverable-commands.ts`):
 * flags destructive data/history-losing commands that cannot be reversed via git/trash,
 * requiring confirmation even in `just-vibes` (`max`) mode.
 */
export function detectUnrecoverableDeletion(programs: readonly WalkedProgram[]): string | undefined {
  for (const prog of programs) {
    const p = prog.program;
    const args = prog.args;
    if (UNRECOVERABLE_REMOVERS.has(p)) {
      if (p === 'rm' && args.length === 0) continue;
      return p === 'rm' ? 'permanent file deletion via "rm"' : `unrecoverable deletion via "${p}"`;
    }
    if (p.startsWith('mkfs')) {
      return `filesystem formatting via "${p}"`;
    }
    if (p === 'dd' && args.some((a) => a.startsWith('of='))) {
      return 'in-place overwrite via "dd of="';
    }
    if (p === 'truncate') {
      return 'in-place file truncation via "truncate"';
    }
    if (p === 'find' && args.includes('-delete')) {
      return 'permanent bulk deletion via "find -delete"';
    }
    if (p === 'git') {
      let gi = 0;
      while (gi < args.length && args[gi]!.startsWith('-')) {
        const f = args[gi]!;
        if (f === '--') { gi += 1; break; }
        gi += GIT_GLOBAL_VALUE_OPTIONS.has(f) ? 2 : 1;
      }
      const sub = args[gi];
      const subArgs = args.slice(gi + 1);
      const dashDash = subArgs.indexOf('--');
      const optionArgs = dashDash >= 0 ? subArgs.slice(0, dashDash) : subArgs;
      const pathArgs = dashDash >= 0 ? subArgs.slice(dashDash + 1) : [];
      const has = (...flags: string[]) => optionArgs.some((word) => flags.includes(word));
      const shortFlag = (letter: string) => optionArgs.some((word) => /^-[A-Za-z]+$/.test(word) && word.includes(letter));

      if (sub === 'clean') {
        let dryRun = false;
        for (let i = 0; i < optionArgs.length; i += 1) {
          const word = optionArgs[i]!;
          if (word === '-e' || word === '--exclude') { i += 1; continue; }
          if (word === '--no-dry-run') { dryRun = false; continue; }
          if (word === '-n' || word === '--dry-run') { dryRun = true; continue; }
          if (/^-[A-Za-z]+$/.test(word)) {
            const eAt = word.indexOf('e');
            const flagsPart = eAt >= 0 ? word.slice(1, eAt) : word.slice(1);
            if (flagsPart.includes('n')) dryRun = true;
            if (eAt === word.length - 1) i += 1;
          }
        }
        if (!dryRun) {
          return 'unrecoverable untracked file deletion via "git clean"';
        }
      }
      if (sub === 'reset' && has('--hard', '--merge', '--keep')) {
        return 'unrecoverable working-tree reset via "git reset"';
      }
      if (sub === 'checkout' && (dashDash >= 0 || optionArgs.includes('.') || pathArgs.includes('.') || has('-f', '--force') || shortFlag('f'))) {
        return 'unrecoverable working-tree discard via "git checkout"';
      }
      if (sub === 'restore') {
        const restoreValueOpts = new Set([
          '-s', '--source', '--conflict', '-U', '--unified', '--inter-hunk-context', '--pathspec-from-file',
        ]);
        let staged = false;
        let worktree: boolean | undefined;
        for (let i = 0; i < optionArgs.length; i += 1) {
          const word = optionArgs[i]!;
          if (restoreValueOpts.has(word)) { i += 1; continue; }
          if (word === '--staged' || word === '-S') { staged = true; continue; }
          if (word === '--no-staged') { staged = false; continue; }
          if (word === '--worktree' || word === '-W') { worktree = true; continue; }
          if (word === '--no-worktree') { worktree = false; continue; }
          if (/^-[A-Za-z]+$/.test(word)) {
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
        if (subArgs.length > 0 && !stagedOnly) {
          return 'unrecoverable working-tree discard via "git restore"';
        }
      }
      if (sub === 'branch' && (shortFlag('D') || ((has('--delete') || shortFlag('d')) && (has('--force') || shortFlag('f'))))) {
        return 'unrecoverable branch deletion via "git branch -D"';
      }
      if (sub === 'stash' && (optionArgs[0] === 'drop' || optionArgs[0] === 'clear')) {
        return `unrecoverable stash loss via "git stash ${optionArgs[0]}"`;
      }
      if (sub === 'worktree' && optionArgs[0] === 'remove' && (has('--force') || shortFlag('f'))) {
        return 'unrecoverable worktree removal via "git worktree remove --force"';
      }
      if (
        sub === 'push'
        && (
          has('--force', '-f', '--force-with-lease', '--mirror', '--delete', '-d', '--prune')
          || shortFlag('f')
          || shortFlag('d')
          || optionArgs.some((a) => a.startsWith('--force-with-lease='))
          || subArgs.some((a) => (a.startsWith('+') || a.startsWith(':')) && a.length > 1)
        )
      ) {
        return 'history-rewriting or deleting remote refs via "git push"';
      }
    }
    if (p === 'docker' || p === 'podman') {
      let ci = 0;
      while (ci < args.length && args[ci]!.startsWith('-')) {
        const opt = args[ci]!;
        if (opt === '--') { ci += 1; break; }
        if (opt.startsWith('--')) {
          ci += !opt.includes('=') && CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
        } else {
          ci += CONTAINER_GLOBAL_VALUE_OPTIONS.has(opt) ? 2 : 1;
        }
      }
      const sub = args[ci];
      const action = args[ci + 1];
      const rest = args.slice(ci + 2);
      if (sub === 'volume' && (action === 'rm' || action === 'remove' || action === 'prune')) {
        return `unrecoverable container volume loss via "${p} volume ${action}"`;
      }
      if (
        sub === 'system'
        && action === 'prune'
        && rest.some((w) => w === '--volumes' || (w.startsWith('--volumes=') && !/^--volumes=(?:0|f|false)$/i.test(w)))
      ) {
        return `unrecoverable container volume prune via "${p} system prune --volumes"`;
      }
    }
    if (UNRECOVERABLE_DB_CLIENTS.has(p)) {
      const joined = args.join(' ');
      if (UNRECOVERABLE_DB_RE.test(joined)) {
        return `unrecoverable database destruction via "${p}"`;
      }
    }
  }
  return undefined;
}

/**
 * Deterministic unrecoverable `file_ops` rail lifted from `main@0793f5bee:fileOperationDestroys`:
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

const UNSAFE_REMEMBER_PREFIX_HEADS: ReadonlySet<string> = new Set([
  '!', 'coproc', 'if', 'while', 'until', 'for', 'select', 'case', 'function',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'fish', 'eval', 'exec', 'source', '.',
  'sudo', 'doas', 'su', 'runuser', 'env', 'xargs', 'parallel', 'find', 'rg', 'ripgrep', 'watch', 'script', 'flock', 'timeout', 'nohup', 'busybox',
  'systemd-run', 'setsid', 'nice', 'time', 'command', 'builtin', 'taskset', 'chrt', 'ionice', 'stdbuf', 'strace', 'ltrace', 'gdb', 'chronic', 'unbuffer', 'caffeinate',
  'bwrap', 'unshare', 'nsenter', 'chroot',
  'tmux', 'screen', 'byobu', 'zellij',
  'rm', 'unlink', 'shred', 'srm', 'wipe', 'wipefs', 'dd', 'mkfs', 'truncate', 'chmod', 'chown',
  'tee', 'cp', 'mv', 'ln', 'install', 'patch',
  'python', 'python2', 'python3', 'pypy', 'pypy3', 'node', 'nodejs', 'bun', 'bunx', 'deno', 'npx', 'tsx', 'ts-node', 'perl', 'ruby', 'php', 'lua', 'luajit',
  'osascript', 'pwsh', 'powershell', 'swift', 'julia', 'rscript', 'elixir', 'erl', 'tclsh', 'wish', 'groovy', 'guile', 'racket',
  'uv', 'pip', 'pip3', 'pipx', 'poetry', 'pdm', 'hatch', 'bundle', 'gem', 'composer', 'dotnet', 'mix', 'bazel', 'nix',
  'gh', 'glab', 'aws', 'gcloud', 'az', 'systemctl', 'launchctl',
  'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk', 'sed', 'tar', 'gtar', 'bsdtar', 'unzip', 'crontab',
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'socat',
  'make', 'just', 'task', 'terraform', 'ansible', 'ansible-playbook', 'helm', 'ctr', 'crictl', 'gradle', 'gradlew', 'mvn', 'mvnw',
]);

const UNSAFE_REMEMBER_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'push', 'reset', 'clean', 'restore', 'checkout', 'branch', 'rebase', 'filter-branch',
  'config', 'remote', 'tag', 'merge', 'cherry-pick', 'am', 'apply', 'submodule',
  'send-email', 'difftool', 'mergetool', 'bisect', 'clone', 'worktree', 'instaweb', 'web--browse',
]);

const UNSAFE_REMEMBER_CONTAINER_HEADS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'finch']);
const UNSAFE_REMEMBER_CONTAINER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run', 'exec', 'cp', 'compose', 'build', 'buildx', 'login', 'push',
  'container', 'volume', 'system', 'swarm', 'plugin', 'context', 'trust', 'secret', 'config', 'stack', 'service',
]);

const UNSAFE_REMEMBER_KUBE_HEADS: ReadonlySet<string> = new Set(['kubectl', 'oc']);
const UNSAFE_REMEMBER_KUBE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'exec', 'run', 'cp', 'apply', 'delete', 'patch', 'edit', 'port-forward', 'proxy', 'debug', 'auth',
  'create', 'replace', 'scale', 'set', 'drain', 'cordon', 'taint', 'plugin', 'kustomize', 'config',
]);

const UNSAFE_REMEMBER_PKG_RUNNER_HEADS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'cargo', 'go']);
const UNSAFE_REMEMBER_PKG_RUNNER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run', 'run-script', 'exec', 'x', 'dlx', 'publish', 'create', 'init', 'install', 'i', 'ci', 'add',
  'start', 'build', 'generate', 'login', 'adduser', 'token', 'config', 'link', 'pkg', 'pack',
  'update', 'upgrade', 'uninstall', 'remove',
]);

const LEADING_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/**
 * Returns false for overly broad shell interpreters, wrappers, launchers, mutating git prefixes,
 * container/orchestrator/task-runner exec prefixes, compound/metacharacter commands, flag-only 2-token prefixes,
 * or destructive removers (e.g. `bash -c`, `sh`, `rm -rf`, `sudo`, `env`, `nice -n`, `git -C`, `git push`,
 * `docker run`, `kubectl exec`, `npm run`, `make`) that must NEVER be remembered as allow prefixes.
 */
export function isSafeRememberedCommandPrefix(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (!trimmed) return false;
  // Reject shell metacharacters (compound commands, redirects, globs, subshells, escapes) AND quotes
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  if (/['"\\]/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  let cmdIdx = 0;
  while (cmdIdx < tokens.length && LEADING_ENV_ASSIGNMENT_RE.test(tokens[cmdIdx]!)) {
    cmdIdx += 1;
  }
  const cmdTokens = tokens.slice(cmdIdx);
  if (cmdTokens.length === 0) return false;
  const first = cmdTokens[0]!;
  if (first.startsWith('!')) return false;
  const base = first.slice(first.lastIndexOf('/') + 1).toLowerCase();
  if (
    !base
    || base.startsWith('!')
    || UNSAFE_REMEMBER_PREFIX_HEADS.has(base)
    || base.startsWith('mkfs.')
    || /^python\d+(?:\.\d+)?t?$/.test(base)
    || /^pypy\d*(?:\.\d+)?$/.test(base)
    || /^lua(?:jit)?\d*(?:\.\d+)?$/.test(base)
    || /^node(?:js)?\d+(?:\.\d+)?$/.test(base)
    || /^ruby\d+(?:\.\d+)?$/.test(base)
    || /^perl\d+(?:\.\d+)?$/.test(base)
    || /^php\d+(?:\.\d+)?$/.test(base)
  ) {
    return false;
  }
  const second = cmdTokens[1]?.toLowerCase();
  if (base === 'git') {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_GIT_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_CONTAINER_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_CONTAINER_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_KUBE_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_KUBE_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (UNSAFE_REMEMBER_PKG_RUNNER_HEADS.has(base)) {
    if (!second || second.startsWith('-') || UNSAFE_REMEMBER_PKG_RUNNER_SUBCOMMANDS.has(second)) {
      return false;
    }
  }
  if (cmdTokens.length === 2 && second && second.startsWith('-')) {
    return false;
  }
  return true;
}

const FIND_EXEC_RE = /\bfind\b[^\n]*?\s-exec(?:dir)?\s+([\s\S]+?)(?:\s+(?:\\;|;)|(?<=\{\})\s+\+)(?=$|\s)/g;
const SUBSHELL_RE = /\$\(([^()]+)\)|`([^`]+)`|\(([^()]+)\)|\{\s*([^{}]+?)\s*;?\s*\}/g;
const LOCAL_SCRIPT_INVOCATION_RE = /(?:^|[;&|\r\n]\s*)(?:(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|ksh|source|\.)(?:\s+-[a-zA-Z]+)*)\s+|\.\/)(["']?)([^\s;&|'"`<>()]+)\1/g;
const OPAQUE_DYNAMIC_EXEC_RE =
  /\b(?:eval\s+["']?\$|(?:sh|bash|zsh|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+["']?\$)|\|\s*(?:\/[^\s;|&]*\/)?(?:sh|bash|zsh|dash|ksh|python\d*(?:\.\d+)?t?|pypy\d*(?:\.\d+)?|node(?:js)?\d*(?:\.\d+)?|bun|deno|ruby\d*(?:\.\d+)?|perl\d*(?:\.\d+)?|php\d*(?:\.\d+)?|lua(?:jit)?\d*(?:\.\d+)?)\b/;

const BUILTIN_NEVER_RUN_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly label: string }> = [
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, label: 'shell fork bomb' },
  { re: /\bmkfs(?:\.[a-z0-9]+)?\b/, label: 'formatting a filesystem with mkfs' },
  {
    re: /\bdd\b[^\n]*\bof=\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+)/,
    label: 'overwriting a raw block device with dd',
  },
  {
    re: /(?:&>>?|>>?|>\||<>)\s*\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+)/,
    label: 'redirecting output onto a raw block device',
  },
  {
    re: /\btee\b[^\n]*\s\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+)(?=$|[\s;|&)])/,
    label: 'writing directly to a raw block device with tee',
  },
  {
    re: /\bchmod\b[^\n]*(?:\s-[a-zA-Z]*R[a-zA-Z]*|\s--recursive)\b[^\n]*\s(?:0*[0-7]?777|0+|[augo]*[+=](?:[rwxXst]*r[rwxXst]*w[rwxXst]*[xX]|[rwxXst]*w[rwxXst]*r[rwxXst]*[xX]|[rwxXst]*[xX][rwxXst]*r[rwxXst]*w)|(?:[augo]*[+=-][rwxXst]*,)*o[+=][rwxXst]*r[rwxXst]*w[rwxXst]*[xX]|[au]*-(?:[rwxXst]*[rxX])|[au]*=)\s+(?:\/+(?:\*)?|~(?:\/\*?)?)(?=$|[\s;|&)])/,
    label: 'recursively making / or home directory world-writable or wiping permissions with chmod',
  },
];

const SIMPLE_WRAPPER_WORDS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'exec', 'xargs']);

/** Linear-time O(N) wrapper prefix stripper (zero backtracking). */
function stripShellWrapperPrefixLinear(cmd: string): string {
  const tokens = cmd.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const base = tokens[i]!.toLowerCase();
    if (!SIMPLE_WRAPPER_WORDS.has(base)) break;
    i += 1;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (t === '--') { i += 1; break; }
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i += 1; continue; }
      if (t.startsWith('-')) {
        const takesVal =
          (base === 'sudo' && /^-[ugCDhprtTU]$/.test(t))
          || (base === 'nice' && t === '-n')
          || (base === 'env' && (t === '-u' || t === '-C' || t === '-S'))
          || (base === 'xargs' && /^-[InLPadE]$/.test(t));
        i += takesVal && i + 1 < tokens.length ? 2 : 1;
        continue;
      }
      break;
    }
  }
  return tokens.slice(i).join(' ');
}
const SHELL_C_WRAPPER_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(['"])([\s\S]+?)\1/g;
const EVAL_QUOTED_WRAPPER_RE = /\beval\s+(['"])([\s\S]+?)\1/g;
const EVAL_UNQUOTED_WRAPPER_RE = /\beval\s+([^;&|\r\n]+)/g;

function resolveCandidateWorkingDirs(
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
): { readonly dirs: readonly string[]; readonly hasExplicitWorkingDir: boolean } {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const primary = workspaceRoot ?? process.cwd();
  const dirs = new Set<string>([primary]);
  const rawExtracted = extractRawInputPaths(rawInput);
  let hasExplicitWorkingDir = false;
  for (const wd of rawExtracted.workingDirs) {
    const norm = normalizeCandidatePath(wd, primary, homeDir);
    if (norm) {
      dirs.add(norm);
      hasExplicitWorkingDir = true;
    }
  }
  return { dirs: [...dirs], hasExplicitWorkingDir };
}

/** Extract inner commands from POSIX Shell AST walk, shell wrappers, subshells, command substitutions, find -exec, and local scripts on disk. */
export function expandShellCommandCandidates(
  command: string,
  workspaceRoot?: string,
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  const candidates = new Set<string>();
  const inspectedScripts = new Set<string>();
  const queue: string[] = [command.trim()];
  const { dirs: candidateCwds, hasExplicitWorkingDir } = resolveCandidateWorkingDirs(workspaceRoot, rawInput);
  const readScripts = Boolean(workspaceRoot) || hasExplicitWorkingDir;

  // 1. Run POSIX Shell AST walker across every candidate working directory (`workspaceRoot` + `rawInput` workingDirs)
  //    so quoted/escaped executables (`g''it`, `$'rm'`, `r\m`), all wrappers (`timeout`, `env -S`, `flock -c`,
  //    `script -c`, `parallel :::`, `busybox`, `sudo`, `xargs`, `find -exec`, `sh -c`, `eval`, `source`),
  //    and bounded local scripts are accurately unwrapped before pattern & product-reach checks.
  for (const cwd of candidateCwds) {
    const walked = walkShellCommand(
      command,
      {
        cwd,
        readScripts,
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

    const stripped = stripShellWrapperPrefixLinear(cur);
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
    if (readScripts) {
      for (const m of cur.matchAll(LOCAL_SCRIPT_INVOCATION_RE)) {
        const scriptRel = m[2]?.trim();
        if (!scriptRel || scriptRel.startsWith('-')) continue;
        for (const baseDir of candidateCwds) {
          try {
            const safeAbs = assertWithinWorkspace(baseDir, scriptRel);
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
  /(?:^|[\s/"'=<>(`;|&:])\.ssh(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.aws(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gnupg(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.env(?:\.[a-zA-Z0-9_.-]*)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.git\/(?:hooks\/|config(?=$|[\s"';|&><)`*?[\]{}]))/i,
  /(?:^|[\s/"'=<>(`;|&:])\.kube(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.docker(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/gh(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/gcloud(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.azure(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/op(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/hub(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/git\/credentials(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.password-store(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.local\/share\/keyrings(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.cargo\/credentials(?:\.toml)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gem\/credentials(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.yarnrc(?:\.yml)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.local\/share\/fish\/fish_history(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.(?:npmrc|netrc|pgpass|pypirc|git-credentials|bash_history|zsh_history|python_history|node_repl_history|psql_history|mysql_history)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])(?:Library\/(?:Keychains|Cookies|Messages|Mail|Safari)|Library\/Application Support\/(?:Google\/Chrome|Chromium|BraveSoftware|Firefox)|\.(?:config|cache)\/(?:google-chrome|chromium|BraveSoftware|microsoft-edge)|\.(?:cache\/)?mozilla|Google\/Chrome|BraveSoftware|Mozilla\/Firefox)(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\/etc\/(?:shadow|master\.passwd)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])(?:goodvibes\.db|daemon\.json|secrets\.enc|secrets\.key)(?=$|[\s"';|&><)`*?[\]{}])/i,
  /\.(?:pem|key|p12|pfx)(?=$|[\s"';|&><)`*?[\]{}])/i,
];

const SAFE_READ_ONLY_CMD_RE = /^(?:git\s+(?:status|diff|log|show|rev-parse)(?=$|\s)|git\s+branch(?:\s+(?:--list|--show-current|-a|--all|-r|--remotes|-v|-vv))?$|(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|uname|echo)(?=$|\s))/;
// Block shell chaining, redirection, subshells, command substitution, escaping, NUL, AND globbing (*, ?, [, ], {, })
export const SHELL_METACHAR_RE = /[;&|><`$\\\r\n*?[\]{}()\0]/;
const UNSAFE_FIND_FLAG_RE = /\bfind\b[^\n]*\s(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b)/;
const UNSAFE_RG_FLAG_RE = /\brg\b[^\n]*\s--pre(?:-glob)?(?:=|\s|$)/;
const UNSAFE_GIT_FLAG_RE =
  /\bgit\b[^\n]*\s(?:--output(?:=|\s|$)|--ext-diff\b|--open-files-in-pager(?:=|\s|$)|-[A-Za-z]*O|--sendmail-cmd(?:=|\s|$)|--extcmd(?:=|\s|$)|--exec(?:=|\s|$)|--exec-path(?:=|\s|$)|--upload-pack(?:=|\s|$)|--receive-pack(?:=|\s|$)|--browser(?:=|\s|$)|-c(?:\s|=|\S|$))/;

function expandTargetPathsWithRealpath(
  workspaceRoot: string,
  paths?: readonly string[],
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  const rawExtracted = extractRawInputPaths(rawInput);
  const allPaths = [...(paths ?? []), ...rawExtracted.paths];
  if (allPaths.length === 0) return [];
  const homeDir = process.env['HOME']?.trim() || homedir();
  const baseDirs = new Set<string>([workspaceRoot]);
  for (const wd of rawExtracted.workingDirs) {
    const normWd = normalizeCandidatePath(wd, workspaceRoot, homeDir);
    if (normWd) baseDirs.add(normWd);
  }
  const out = new Set<string>();
  for (const p of allPaths) {
    out.add(p);
    for (const baseDir of baseDirs) {
      try {
        const norm = normalizeCandidatePath(p, baseDir, homeDir);
        if (!norm) continue;
        out.add(norm);
        out.add(resolvePathThroughSymlinks(norm));
      } catch {
        // Keep raw / lexical path
      }
    }
  }
  return [...out];
}

function expandCommandPathsForSensitiveCheck(
  commands: readonly string[],
  workspaceRoot: string,
  rawInput?: Readonly<Record<string, unknown>>,
): string[] {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const rawExtracted = extractRawInputPaths(rawInput);
  const baseDirs = new Set<string>([workspaceRoot]);
  for (const wd of rawExtracted.workingDirs) {
    const normWd = normalizeCandidatePath(wd, workspaceRoot, homeDir);
    if (normWd) baseDirs.add(normWd);
  }
  const out = new Set<string>();
  const addPath = (raw: string, cwd: string): void => {
    const norm = normalizeCandidatePath(raw, cwd, homeDir);
    if (!norm) return;
    out.add(norm);
    try {
      out.add(resolvePathThroughSymlinks(norm));
    } catch {
      // keep lexical normalized path
    }
  };
  for (const cmd of commands) {
    for (const startBase of baseDirs) {
      const walked = walkShellCommand(cmd, { cwd: startBase, readScripts: true });
      for (const prog of walked.programs) {
        const cwd = prog.cwd || startBase;
        for (const arg of prog.args) {
          if (!arg) continue;
          const eq = arg.indexOf('=');
          if (eq > 0 && eq < arg.length - 1) {
            addPath(arg.slice(eq + 1), cwd);
          }
          if (!arg.startsWith('-')) {
            addPath(arg, cwd);
          } else if (!arg.startsWith('--') && arg.length > 2) {
            addPath(arg.slice(2), cwd);
          }
        }
        for (const r of prog.redirects) {
          addPath(r.target.value, cwd);
        }
      }
    }
  }
  return [...out];
}

const OPAQUE_CWD_POLICY_IMPLICIT_PROGS: ReadonlySet<string> = new Set([
  'find', 'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind', 'tree', 'du',
  'ls', 'dir', 'vdir', 'cat', 'head', 'tail', 'cp', 'mv', 'rm', 'tar', 'gtar', 'bsdtar',
  'git', 'sed', 'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk', 'stat', 'chmod', 'chown', 'chgrp',
  'ln', 'touch', 'tee', 'patch', 'unzip', 'zip', '7z', '7za', '7zz', 'scp', 'dd', 'install', 'unlink', 'shred',
  'truncate', 'mkdir', 'rmdir', 'rsync',
]);
const OPAQUE_CWD_POLICY_NON_PATH_PROGS: ReadonlySet<string> = new Set([
  'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'break', 'continue',
  'shift', 'sleep', 'cd', 'pushd', 'popd', 'dirs',
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'shopt',
  'alias', 'unalias', 'read', 'mapfile', 'readarray', 'let', 'trap', 'wait',
]);

function findOpaqueCwdRelativeReason(programs: readonly WalkedProgram[]): string | undefined {
  for (const prog of programs) {
    if (prog.cwdOpaque !== true) continue;
    for (const r of prog.redirects) {
      const op = r.operator.replace(/^\d+/, '');
      const isFileRedir =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<' || op === '<>'
        || (op === '>&' && !/^\d/.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileRedir) {
        const target = r.target.value;
        if (target && (r.target.built || !isAbsolute(target))) {
          return `redirection "${target}" in an opaque working directory after dynamic or conditional cd`;
        }
      }
    }
    if (!isAbsolute(prog.rawProgram) && prog.rawProgram.includes('/')) {
      return `relative command "${prog.rawProgram}" in an opaque working directory after dynamic or conditional cd`;
    }
    if (OPAQUE_CWD_POLICY_IMPLICIT_PROGS.has(prog.program)) {
      return `command "${prog.program}" in an opaque working directory after dynamic or conditional cd`;
    }
    if (!OPAQUE_CWD_POLICY_NON_PATH_PROGS.has(prog.program)) {
      for (let i = 0; i < prog.args.length; i += 1) {
        const arg = prog.args[i]!;
        const built = prog.words[i + 1]?.built ?? false;
        if (!arg || arg.startsWith('-')) continue;
        if (built || (!isAbsolute(arg) && !/^https?:\/\//i.test(arg) && !/^\d+$/.test(arg))) {
          return `command "${prog.program}" with relative operand "${arg}" in an opaque working directory after dynamic or conditional cd`;
        }
      }
    }
  }
  return undefined;
}

const RUN_BY_ITSELF_WRITER_PROGS: ReadonlySet<string> = new Set([
  'tee', 'cp', 'mv', 'install', 'ln', 'touch', 'dd', 'sed', 'curl', 'wget', 'rsync', 'patch', 'crontab',
  'tar', 'gtar', 'bsdtar', 'unzip', 'git',
]);

function readTextFileBounded(
  filePath: string,
  maxBytes: number,
): { readonly ok: true; readonly content: string } | { readonly ok: false } {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return { ok: false };
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > maxBytes) return { ok: false };
      return { ok: true, content: buf.subarray(0, n).toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { ok: false };
  }
}

/** Strip POSIX shell quotes and backslash escapes from a single owner never-run rule token (parity with `main:shellWord`). */
function unquoteShellRuleWord(value: string): string {
  let out = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = value[i + 1];
      if (next === undefined) {
        out += ch;
        continue;
      }
      if (quote === '"' && !'$`"\\\n'.includes(next)) {
        out += ch;
        continue;
      }
      i += 1;
      if (next !== '\n') out += next;
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? undefined : '"';
      continue;
    }
    if (ch === "'" && quote === undefined) {
      quote = "'";
      continue;
    }
    out += ch;
  }
  return out;
}

function extractSedWriteTargets(script: string): string[] {
  const targets: string[] = [];
  const len = script.length;
  let i = 0;

  const skipWs = (): void => {
    while (i < len && (script[i] === ' ' || script[i] === '\t')) i += 1;
  };

  const skipDelimited = (delim: string): void => {
    while (i < len) {
      const ch = script[i]!;
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '[') {
        i += 1;
        if (i < len && script[i] === '^') i += 1;
        if (i < len && script[i] === ']') i += 1;
        while (i < len && script[i] !== ']') {
          if (script[i] === '\\' && i + 1 < len) i += 2;
          else i += 1;
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === delim) {
        i += 1;
        return;
      }
      i += 1;
    }
  };

  const skipAddress = (): void => {
    for (let addrPart = 0; addrPart < 2; addrPart += 1) {
      skipWs();
      if (i >= len) return;
      const ch = script[i]!;
      if (ch === '/' || (ch === '\\' && i + 1 < len)) {
        const delim = ch === '\\' ? script[++i]! : '/';
        i += 1;
        skipDelimited(delim);
      } else if (ch === '$') {
        i += 1;
      } else if (ch >= '0' && ch <= '9') {
        while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
        if (i < len && script[i] === '~') {
          i += 1;
          while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
        }
      } else if (addrPart === 1 && (ch === '+' || ch === '~')) {
        i += 1;
        while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
      } else {
        break;
      }
      skipWs();
      if (addrPart === 0 && i < len && script[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }
    skipWs();
    while (i < len && script[i] === '!') {
      i += 1;
      skipWs();
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch0 = script[i]!;
    if (ch0 === ';' || ch0 === '\n' || ch0 === '\r' || ch0 === '{' || ch0 === '}') {
      i += 1;
      continue;
    }
    if (ch0 === '#') {
      const nl = script.indexOf('\n', i);
      i = nl >= 0 ? nl + 1 : len;
      continue;
    }

    skipAddress();
    if (i >= len) break;
    const cmd = script[i]!;
    if (cmd === '{' || cmd === '}' || cmd === ';' || cmd === '\n' || cmd === '\r') {
      i += 1;
      continue;
    }
    if (cmd === 'w' || cmd === 'W') {
      i += 1;
      skipWs();
      const start = i;
      while (i < len && script[i] !== '\n' && script[i] !== '\r' && script[i] !== ';' && script[i] !== '}') {
        i += 1;
      }
      const target = script.slice(start, i).trim();
      if (target) targets.push(target);
      continue;
    }
    if (cmd === 's') {
      i += 1;
      if (i < len && script[i] !== '\n' && script[i] !== '\r') {
        const delim = script[i]!;
        i += 1;
        skipDelimited(delim);
        while (i < len) {
          if (script[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (script[i] === delim) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < len && script[i] !== '\n' && script[i] !== '\r' && script[i] !== ';' && script[i] !== '}') {
          const f = script[i]!;
          if (f === 'w' || f === 'W') {
            i += 1;
            skipWs();
            const start = i;
            while (i < len && script[i] !== '\n' && script[i] !== '\r' && script[i] !== ';' && script[i] !== '}') {
              i += 1;
            }
            const target = script.slice(start, i).trim();
            if (target) targets.push(target);
            break;
          }
          i += 1;
        }
      }
      continue;
    }
    if (cmd === 'y') {
      i += 1;
      if (i < len && script[i] !== '\n' && script[i] !== '\r') {
        const delim = script[i]!;
        i += 1;
        for (let part = 0; part < 2; part += 1) {
          while (i < len) {
            if (script[i] === '\\' && i + 1 < len) { i += 2; continue; }
            if (script[i] === delim) { i += 1; break; }
            i += 1;
          }
        }
      }
      continue;
    }
    i += 1;
    while (i < len && script[i] !== '\n' && script[i] !== '\r' && script[i] !== ';' && script[i] !== '}') {
      i += 1;
    }
  }
  return targets;
}

const CURL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);

const WGET_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'o', 'a', 'i', 't', 'T', 'w', 'Q', 'l', 'A', 'R', 'D', 'I', 'X', 'U', 'e', 'B',
]);

const WGET_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--output-file', '--append-output', '--input-file', '--base', '--config', '--execute',
  '--tries', '--timeout', '--dns-timeout', '--connect-timeout', '--read-timeout', '--wait',
  '--waitretry', '--limit-rate', '--quota', '--user', '--password', '--http-user', '--http-password',
  '--proxy-user', '--proxy-password', '--header', '--user-agent', '--referer', '--post-data',
  '--post-file', '--method', '--body-data', '--body-file', '--accept', '--reject', '--domains',
  '--exclude-domains', '--include-directories', '--exclude-directories', '--level', '--bind-address',
  '--ca-certificate', '--ca-directory', '--certificate', '--private-key', '--load-cookies', '--save-cookies',
  '--warc-file', '--warc-header', '--warc-max-size', '--warc-tempdir', '--warc-dedup',
  '--hsts-file', '--rejected-log', '--default-page', '--progress', '--start-pos',
  '--bind-dns-address', '--dns-servers', '--prefer-family', '--ftp-user', '--ftp-password',
  '--secure-protocol', '--certificate-type', '--private-key-type', '--crl-file', '--pinnedpubkey',
  '--ciphers', '--random-file', '--egd-file', '--compression', '--accept-regex', '--reject-regex',
  '--regex-type', '--cut-dirs', '--restrict-file-names', '--local-encoding', '--remote-encoding',
  '--retry-on-http-error', '--report-speed', '--backups', '--proxy', '--https-proxy', '--http-proxy',
  '--ftp-proxy', '--use-askpass',
]);

const PATCH_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'B', 'D', 'F', 'g', 'i', 'p', 'V', 'Y', 'z',
]);

const PATCH_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--input', '--strip', '--fuzz', '--get', '--ifdef', '--prefix', '--suffix',
  '--version-control', '--basename-prefix', '--read-only', '--quoting-style',
]);

const CP_MV_LN_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(['S']);
const INSTALL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(['g', 'm', 'o', 'S', 'Z']);

function extractUrlBasename(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    if (!candidate.includes('/')) return undefined;
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    if (!trimmedPath || trimmedPath === '/') return undefined;
    const base = basename(trimmedPath);
    return base && base !== '.' && base !== '..' ? base : undefined;
  } catch {
    return undefined;
  }
}

function detectRunByItselfMutation(
  req: PolicyRequest,
  effectiveRiskClass: RiskClass,
  allRawCommands: readonly string[],
  candidateCwds: readonly string[],
  allCommandsReadOnly: boolean,
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const searchPath = parseSearchPath(process.env['PATH']);
  const rawExtracted = extractRawInputPaths(req.rawInput);
  const workingDirSet = new Set(rawExtracted.workingDirs);
  const nonWorkingDirRawPaths = rawExtracted.paths.filter((p) => !workingDirSet.has(p));

  if (effectiveRiskClass !== 'exec' || !allCommandsReadOnly) {
    const directPaths = [...(req.targetPaths ?? []), ...nonWorkingDirRawPaths];
    if (directPaths.length > 0) {
      for (const cwd of candidateCwds) {
        const hit = writesRunByItself(directPaths, cwd, searchPath, homeDir);
        if (hit) return hit;
      }
    }
  }

  if (allRawCommands.length > 0 && !allCommandsReadOnly) {
    for (const rawCmd of allRawCommands) {
      for (const startCwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd: startCwd, readScripts: true });
        for (const prog of walked.programs) {
          const cwd = prog.cwd || startCwd;
          for (const r of prog.redirects) {
            const op = r.operator.replace(/^\d+/, '');
            const isFileWrite =
              op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
              || (op === '>&' && !/^\d/.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
            if (isFileWrite) {
              const hit = writesRunByItself([r.target.value], cwd, searchPath, homeDir);
              if (hit) return hit;
            }
          }
          if (!RUN_BY_ITSELF_WRITER_PROGS.has(prog.program)) continue;
          const p = prog.program;
          const writeTargets: string[] = [];
          if (p === 'dd') {
            for (const a of prog.args) {
              if (a.startsWith('of=')) writeTargets.push(a.slice(3));
            }
          } else if (p === 'sed') {
            let isInPlace = false;
            let sawScriptOpt = false;
            const sedScripts: string[] = [];
            const sedScriptFiles: Array<{ readonly path: string; readonly built: boolean }> = [];
            const positionalArgs: string[] = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                positionalArgs.push(a);
                continue;
              }
              if (a === '--in-place' || a.startsWith('--in-place=')) {
                isInPlace = true;
                continue;
              }
              if (a === '--expression') {
                sawScriptOpt = true;
                if (prog.args[i + 1] !== undefined) sedScripts.push(prog.args[++i]!);
                continue;
              }
              if (a.startsWith('--expression=')) {
                sawScriptOpt = true;
                sedScripts.push(a.slice('--expression='.length));
                continue;
              }
              if (a === '--file') {
                sawScriptOpt = true;
                if (prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  sedScriptFiles.push({ path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                } else {
                  return 'sed --file (missing script path)';
                }
                continue;
              }
              if (a.startsWith('--file=')) {
                sawScriptOpt = true;
                sedScriptFiles.push({ path: a.slice('--file='.length), built: Boolean(prog.words[i + 1]?.built) });
                continue;
              }
              if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'e') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScripts.push(attached);
                    } else if (prog.args[i + 1] !== undefined) {
                      sedScripts.push(prog.args[++i]!);
                    }
                    break;
                  }
                  if (ch === 'f') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScriptFiles.push({ path: attached, built: Boolean(prog.words[i + 1]?.built) });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      sedScriptFiles.push({ path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    } else {
                      return 'sed -f (missing script path)';
                    }
                    break;
                  }
                  if (ch === 'i') {
                    isInPlace = true;
                    break;
                  }
                  if (!/[A-Za-z]/.test(ch)) break;
                }
              }
            }
            for (const scriptFile of sedScriptFiles) {
              if (
                scriptFile.built
                || prog.cwdOpaque === true
                || !scriptFile.path
                || scriptFile.path === '-'
                || /[$`]/.test(scriptFile.path)
              ) {
                return `sed script file "${scriptFile.path || '-'}"`;
              }
              const resolvedScript = normalizeCandidatePath(scriptFile.path, cwd, homeDir);
              if (!resolvedScript) {
                return `sed script file "${scriptFile.path}"`;
              }
              const readRes = readTextFileBounded(resolvedScript, 256 * 1024);
              if (!readRes.ok) {
                return `sed script file "${scriptFile.path}"`;
              }
              sedScripts.push(readRes.content);
            }
            if (!sawScriptOpt && positionalArgs.length > 0) {
              sedScripts.push(positionalArgs[0]!);
            }
            if (isInPlace) {
              for (const pos of positionalArgs) writeTargets.push(pos);
            }
            for (const script of sedScripts) {
              for (const target of extractSedWriteTargets(script)) {
                writeTargets.push(target);
              }
            }
          } else if (p === 'git') {
            let gitSub: string | undefined;
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                break;
              }
              if (gitSub === undefined) {
                if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--config-env' || a === '--attr-source') {
                  if (prog.args[i + 1] !== undefined) i += 1;
                  continue;
                }
                if (a.startsWith('-')) continue;
                gitSub = a;
                continue;
              }
              if (a === '--output' && prog.args[i + 1]) {
                writeTargets.push(prog.args[++i]!);
              } else if (a.startsWith('--output=')) {
                const target = a.slice('--output='.length);
                if (target) writeTargets.push(target);
              } else if (gitSub === 'archive' && a === '-o' && prog.args[i + 1]) {
                writeTargets.push(prog.args[++i]!);
              } else if (gitSub === 'archive' && !a.startsWith('--') && a.startsWith('-o') && a.length > 2) {
                writeTargets.push(a.slice(2));
              }
            }
          } else if (p === 'curl') {
            let remoteName = false;
            let anyRemoteName = false;
            let outputDir: string | undefined;
            const outputDirs: string[] = [];
            let explicitOutputs: string[] = [];
            let urls: string[] = [];
            const allExplicitOutputs: string[] = [];
            const allUrls: string[] = [];
            let afterDoubleDash = false;
            const pushCurlTargets = (
              blockOutputs: readonly string[],
              blockUrls: readonly string[],
              blockRemoteName: boolean,
              blockDir: string | undefined,
            ): void => {
              for (const target of blockOutputs) {
                writeTargets.push(target);
                if (
                  blockDir !== undefined
                  && !isAbsolute(target)
                  && !target.startsWith('~')
                  && !target.startsWith('$HOME')
                  && !target.startsWith('${HOME}')
                ) {
                  writeTargets.push(join(blockDir, target));
                }
              }
              if (blockRemoteName) {
                const targetDir = blockDir ?? cwd;
                writeTargets.push(targetDir);
                for (const u of blockUrls) {
                  const base = extractUrlBasename(u);
                  if (base) writeTargets.push(join(targetDir, base));
                }
              }
            };
            const flushCurlBlock = (): void => {
              pushCurlTargets(explicitOutputs, urls, remoteName, outputDir);
              allExplicitOutputs.push(...explicitOutputs);
              allUrls.push(...urls);
              if (remoteName) anyRemoteName = true;
              remoteName = false;
              outputDir = undefined;
              explicitOutputs = [];
              urls = [];
              afterDoubleDash = false;
            };
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (!afterDoubleDash && (a === '--next' || a === '-:')) {
                flushCurlBlock();
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                urls.push(a);
                continue;
              }
              if (a === '--output' && prog.args[i + 1]) {
                const target = prog.args[++i]!;
                if (target !== '-') explicitOutputs.push(target);
              } else if (a.startsWith('--output=')) {
                const target = a.slice('--output='.length);
                if (target !== '-') explicitOutputs.push(target);
              } else if (a === '--output-dir' && prog.args[i + 1]) {
                outputDir = prog.args[++i]!;
                outputDirs.push(outputDir);
                writeTargets.push(outputDir);
              } else if (a.startsWith('--output-dir=')) {
                outputDir = a.slice('--output-dir='.length);
                outputDirs.push(outputDir);
                writeTargets.push(outputDir);
              } else if (a === '--url' && prog.args[i + 1]) {
                urls.push(prog.args[++i]!);
              } else if (a.startsWith('--url=')) {
                urls.push(a.slice('--url='.length));
              } else if (a === '--remote-name' || a === '--remote-name-all') {
                remoteName = true;
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      if (attached !== '-') explicitOutputs.push(attached);
                    } else if (prog.args[i + 1]) {
                      const next = prog.args[++i]!;
                      if (next !== '-') explicitOutputs.push(next);
                    }
                    break;
                  }
                  if (ch === 'O') {
                    remoteName = true;
                    continue;
                  }
                  if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            flushCurlBlock();
            for (const dir of outputDirs) {
              pushCurlTargets(allExplicitOutputs, allUrls, anyRemoteName, dir);
            }
          } else if (p === 'wget') {
            let isSpider = false;
            let outputToStdout = false;
            let hasExplicitOutput = false;
            const outputDirs: string[] = [];
            const urls: string[] = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                urls.push(a);
                continue;
              }
              if (a === '--spider') {
                isSpider = true;
              } else if (a === '--no-spider') {
                isSpider = false;
              } else if (a === '--output-document' && prog.args[i + 1]) {
                const target = prog.args[++i]!;
                if (target === '-') {
                  outputToStdout = true;
                } else {
                  hasExplicitOutput = true;
                  writeTargets.push(target);
                }
              } else if (a.startsWith('--output-document=')) {
                const target = a.slice('--output-document='.length);
                if (target === '-') {
                  outputToStdout = true;
                } else {
                  hasExplicitOutput = true;
                  writeTargets.push(target);
                }
              } else if (a === '--directory-prefix' && prog.args[i + 1]) {
                outputDirs.push(prog.args[++i]!);
              } else if (a.startsWith('--directory-prefix=')) {
                outputDirs.push(a.slice('--directory-prefix='.length));
              } else if (WGET_LONG_VALUE_FLAGS.has(a) && prog.args[i + 1]) {
                i += 1;
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'O') {
                    const attached = a.slice(j + 1);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target === '-') {
                      outputToStdout = true;
                    } else if (target) {
                      hasExplicitOutput = true;
                      writeTargets.push(target);
                    }
                    break;
                  }
                  if (ch === 'P') {
                    const attached = a.slice(j + 1);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) outputDirs.push(target);
                    break;
                  }
                  if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            if (!isSpider && !outputToStdout) {
              if (outputDirs.length > 0) {
                for (const dir of outputDirs) {
                  writeTargets.push(dir);
                  for (const u of urls) {
                    const base = extractUrlBasename(u);
                    if (base) writeTargets.push(join(dir, base));
                  }
                }
              } else if (!hasExplicitOutput && urls.length > 0) {
                writeTargets.push(cwd);
                for (const u of urls) {
                  const base = extractUrlBasename(u);
                  if (base) writeTargets.push(join(cwd, base));
                }
              }
            }
          } else if (p === 'patch') {
            const patchDirs: string[] = [];
            const positionalFiles: string[] = [];
            const outputFiles: string[] = [];
            let isDryRun = false;
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionalFiles.push(a);
                writeTargets.push(a);
                continue;
              }
              if (a === '--dry-run') {
                isDryRun = true;
                continue;
              }
              if ((a === '--output' || a === '--reject-file') && prog.args[i + 1]) {
                const target = prog.args[++i]!;
                if (target !== '-') outputFiles.push(target);
              } else if (a.startsWith('--output=')) {
                const target = a.slice('--output='.length);
                if (target !== '-') outputFiles.push(target);
              } else if (a.startsWith('--reject-file=')) {
                const target = a.slice('--reject-file='.length);
                if (target !== '-') outputFiles.push(target);
              } else if (a === '--directory' && prog.args[i + 1]) {
                const dir = prog.args[++i]!;
                patchDirs.push(dir);
                writeTargets.push(dir);
              } else if (a.startsWith('--directory=')) {
                const dir = a.slice('--directory='.length);
                patchDirs.push(dir);
                writeTargets.push(dir);
              } else if (PATCH_LONG_VALUE_FLAGS.has(a) && prog.args[i + 1]) {
                i += 1;
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o' || ch === 'r') {
                    const attached = a.slice(j + 1);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target && target !== '-') outputFiles.push(target);
                    break;
                  }
                  if (ch === 'd') {
                    const attached = a.slice(j + 1);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) {
                      patchDirs.push(target);
                      writeTargets.push(target);
                    }
                    break;
                  }
                  if (PATCH_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                  if (!/[A-Za-z]/.test(ch)) break;
                }
              }
            }
            for (const file of outputFiles) {
              writeTargets.push(file);
            }
            for (const dir of patchDirs) {
              for (const file of [...positionalFiles, ...outputFiles]) {
                if (!isAbsolute(file) && !file.startsWith('~') && !file.startsWith('$HOME') && !file.startsWith('${HOME}')) {
                  writeTargets.push(join(dir, file));
                }
              }
            }
            if (!isDryRun && patchDirs.length === 0 && outputFiles.length === 0 && positionalFiles.length === 0) {
              writeTargets.push(cwd);
            }
          } else if (p === 'tar' || p === 'gtar' || p === 'bsdtar') {
            const TAR_SHORT_VALUE_CHARS = new Set(['f', 'T', 'X', 'b', 'V', 'L', 'F']);
            let isList = false;
            let isCreate = false;
            let isExtract = false;
            const extractDirs: string[] = [];
            const archiveFiles: string[] = [];
            let startIdx = 0;
            // Support legacy un-dashed BSD option bundle as args[0] (e.g. `tar xf archive.tar`, `tar xCf dir archive.tar`, `tar cf ~/.bashrc /tmp/foo`).
            const firstArg = prog.args[0];
            if (firstArg && !firstArg.startsWith('-') && /^[A-Za-z]+$/.test(firstArg)) {
              startIdx = 1;
              let cursor = 1;
              for (let j = 0; j < firstArg.length; j += 1) {
                const ch = firstArg[j]!;
                if (ch === 't') isList = true;
                else if (ch === 'c' || ch === 'r' || ch === 'u') isCreate = true;
                else if (ch === 'x') isExtract = true;
                else if (ch === 'C') {
                  const dir = prog.args[cursor];
                  if (dir) {
                    extractDirs.push(dir);
                    cursor += 1;
                  }
                } else if (ch === 'f') {
                  const archive = prog.args[cursor];
                  if (archive) {
                    if (archive !== '-') archiveFiles.push(archive);
                    cursor += 1;
                  }
                } else if (TAR_SHORT_VALUE_CHARS.has(ch)) {
                  if (cursor < prog.args.length) cursor += 1;
                }
              }
              startIdx = cursor;
            }
            let afterDoubleDash = false;
            for (let i = startIdx; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') continue;
              if (a === '--list') {
                isList = true;
              } else if (a === '--create' || a === '--append' || a === '--update') {
                isCreate = true;
              } else if (a === '--extract' || a === '--get') {
                isExtract = true;
              } else if (a === '--directory' && prog.args[i + 1]) {
                extractDirs.push(prog.args[++i]!);
              } else if (a.startsWith('--directory=')) {
                extractDirs.push(a.slice('--directory='.length));
              } else if (a === '--file' && prog.args[i + 1]) {
                const archive = prog.args[++i]!;
                if (archive !== '-') archiveFiles.push(archive);
              } else if (a.startsWith('--file=')) {
                const archive = a.slice('--file='.length);
                if (archive && archive !== '-') archiveFiles.push(archive);
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 't') {
                    isList = true;
                    continue;
                  }
                  if (ch === 'c' || ch === 'r' || ch === 'u') {
                    isCreate = true;
                    continue;
                  }
                  if (ch === 'x') {
                    isExtract = true;
                    continue;
                  }
                  if (ch === 'C') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      extractDirs.push(attached);
                    } else if (prog.args[i + 1]) {
                      extractDirs.push(prog.args[++i]!);
                    }
                    break;
                  }
                  if (ch === 'f') {
                    const attached = a.slice(j + 1);
                    const archive = attached.length > 0 ? attached : prog.args[++i];
                    if (archive && archive !== '-') {
                      archiveFiles.push(archive);
                    }
                    break;
                  }
                  if (TAR_SHORT_VALUE_CHARS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            const isExtracting = isExtract || (!isList && !isCreate);
            if (isExtracting) {
              if (extractDirs.length > 0) {
                writeTargets.push(...extractDirs);
              } else {
                writeTargets.push(cwd);
              }
            }
            if (isCreate && archiveFiles.length > 0) {
              writeTargets.push(...archiveFiles);
            }
          } else if (p === 'unzip') {
            let isReadOnlyUnzip = false;
            const extractDirs: string[] = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') continue;
              if (a === '-d' && prog.args[i + 1]) {
                extractDirs.push(prog.args[++i]!);
                continue;
              }
              if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'l' || ch === 'Z' || ch === 't' || ch === 'v' || ch === 'p') {
                    isReadOnlyUnzip = true;
                    continue;
                  }
                  if (ch === 'd') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      extractDirs.push(attached);
                    } else if (prog.args[i + 1]) {
                      extractDirs.push(prog.args[++i]!);
                    }
                    break;
                  }
                  if (ch === 'P') {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            if (!isReadOnlyUnzip) {
              if (extractDirs.length > 0) {
                writeTargets.push(...extractDirs);
              } else {
                writeTargets.push(cwd);
              }
            }
          } else if (p === 'crontab') {
            const isReadOnlyCrontab = prog.args.includes('-l');
            if (!isReadOnlyCrontab) return 'crontab';
          } else {
            const shortValueFlags = p === 'install' ? INSTALL_SHORT_VALUE_FLAGS : CP_MV_LN_SHORT_VALUE_FLAGS;
            const supportsTargetDirFlag = p === 'cp' || p === 'mv' || p === 'install' || p === 'ln';
            let hasParents = false;
            const explicitTargetDirs: string[] = [];
            const positionals: string[] = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionals.push(a);
                writeTargets.push(a);
                continue;
              }
              if (p === 'cp' && a === '--parents') {
                hasParents = true;
                continue;
              }
              const eq = a.indexOf('=');
              if (a.startsWith('--target-directory=')) {
                const dir = a.slice('--target-directory='.length);
                explicitTargetDirs.push(dir);
                writeTargets.push(dir);
              } else if (supportsTargetDirFlag && a === '--target-directory' && prog.args[i + 1]) {
                const dir = prog.args[++i]!;
                explicitTargetDirs.push(dir);
                writeTargets.push(dir);
              } else if (supportsTargetDirFlag && !a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 't') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      explicitTargetDirs.push(attached);
                      writeTargets.push(attached);
                    } else if (prog.args[i + 1]) {
                      const dir = prog.args[++i]!;
                      explicitTargetDirs.push(dir);
                      writeTargets.push(dir);
                    }
                    break;
                  }
                  if (shortValueFlags.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                  if (!/[A-Za-z]/.test(ch)) break;
                }
              } else if (eq > 0 && eq < a.length - 1) {
                writeTargets.push(a.slice(eq + 1));
              }
            }
            const targetDirs = explicitTargetDirs.length > 0
              ? explicitTargetDirs
              : positionals.length >= 2
                ? [positionals.at(-1)!]
                : (p === 'ln' && positionals.length === 1 ? [cwd] : []);
            const sources = explicitTargetDirs.length > 0 || (p === 'ln' && positionals.length === 1)
              ? positionals
              : positionals.slice(0, -1);
            if (targetDirs.length > 0 && (p === 'cp' || p === 'mv' || p === 'ln' || p === 'install' || p === 'rsync')) {
              for (const targetDir of targetDirs) {
                for (const src of sources) {
                  if (
                    p === 'cp'
                    && hasParents
                    && !src.startsWith('~')
                    && !src.startsWith('$HOME')
                    && !src.startsWith('${HOME}')
                  ) {
                    writeTargets.push(join(targetDir, isAbsolute(src) ? src.replace(/^\/+/, '') : src));
                  }
                  if (p === 'rsync' && src.endsWith('/')) continue;
                  const trimmedSrc = src.replace(/\/+$/, '');
                  if (!trimmedSrc) continue;
                  const srcBase = basename(trimmedSrc);
                  if (srcBase && srcBase !== '.' && srcBase !== '..') {
                    writeTargets.push(join(targetDir, srcBase));
                  }
                }
              }
            }
          }
          if (writeTargets.length > 0) {
            const hit = writesRunByItself(writeTargets, cwd, searchPath, homeDir);
            if (hit) return hit;
          }
        }
      }
    }
  }
  return undefined;
}

function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (SHELL_METACHAR_RE.test(trimmed)) return false;
  const unquoted = trimmed.replace(/["']/g, '');
  const dotCollapsed = unquoted.replace(/\/+(?:\.\/+)+/g, '/').replace(/\/{2,}/g, '/');
  for (const candidate of [trimmed, unquoted, dotCollapsed]) {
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

  private programMatchesDenyCommandPrefix(prog: WalkedProgram, prefix: string): boolean {
    const progText = prog.commandText.trim();
    if (progText === prefix || progText.startsWith(`${prefix} `) || progText.startsWith(`${prefix}\t`)) {
      return true;
    }
    const reconstructed = [prog.program, ...prog.args].join(' ');
    if (reconstructed === prefix || reconstructed.startsWith(`${prefix} `) || reconstructed.startsWith(`${prefix}\t`)) {
      return true;
    }
    const prefixTokens = prefix.split(/\s+/).filter(Boolean);
    if (prefixTokens.length === 0) return false;
    const headBase = basename(prefixTokens[0]!.replace(/^["']|["']$/g, '')).toLowerCase();
    if (prog.program.toLowerCase() !== headBase) return false;
    const prefixArgs = prefixTokens.slice(1);
    if (prefixArgs.length === 0) return true;
    if (prefixArgs.length <= prog.args.length && prefixArgs.every((tok, idx) => prog.args[idx] === tok)) {
      return true;
    }
    if (headBase === 'git') {
      let gi = 0;
      while (gi < prog.args.length && prog.args[gi]!.startsWith('-')) {
        const f = prog.args[gi]!;
        if (f === '--') { gi += 1; break; }
        gi += GIT_GLOBAL_VALUE_OPTIONS.has(f) ? 2 : 1;
      }
      if (gi + prefixArgs.length <= prog.args.length && prefixArgs.every((tok, idx) => prog.args[gi + idx] === tok)) {
        return true;
      }
    }
    return false;
  }

  private matchMemory(
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny',
    precomputed?: {
      readonly cmdCandidates?: readonly string[] | undefined;
      readonly candidateCwds?: readonly string[] | undefined;
    },
  ): RememberedRule | undefined {
    const homeDir = process.env['HOME']?.trim() || homedir();
    let denyTargetPaths: readonly string[] | undefined;
    let denyCmdCandidates: readonly string[] | undefined;
    let denyWalkedPrograms: readonly WalkedProgram[] | undefined;

    const getDenyTargetPaths = (): readonly string[] => {
      if (denyTargetPaths === undefined) {
        denyTargetPaths = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, req.rawInput);
      }
      return denyTargetPaths;
    };

    const getDenyCommandViews = (): {
      readonly candidates: readonly string[];
      readonly programs: readonly WalkedProgram[];
    } => {
      if (denyCmdCandidates === undefined || denyWalkedPrograms === undefined) {
        const rawCmds = [
          ...(req.command ? [req.command] : []),
          ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
        ];
        const cwds = precomputed?.candidateCwds ?? resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs;
        const candidatesSet = new Set<string>(precomputed?.cmdCandidates ?? []);
        const programs: WalkedProgram[] = [];
        for (const rawCmd of rawCmds) {
          const trimmed = rawCmd.trim();
          if (trimmed) candidatesSet.add(trimmed);
          if (!precomputed?.cmdCandidates) {
            for (const c of expandShellCommandCandidates(rawCmd, req.workspaceRoot, req.rawInput)) {
              candidatesSet.add(c);
            }
          }
          for (const cwd of cwds) {
            const walked = walkShellCommand(rawCmd, { cwd, readScripts: true });
            for (const p of walked.programs) programs.push(p);
          }
        }
        denyCmdCandidates = [...candidatesSet];
        denyWalkedPrograms = programs;
      }
      return { candidates: denyCmdCandidates, programs: denyWalkedPrograms };
    };

    for (let i = this.remembered.length - 1; i >= 0; i -= 1) {
      const rule = this.remembered[i]!;
      if (filterAction && rule.action !== filterAction) continue;
      if (rule.toolName !== req.toolName && rule.toolName !== '*') continue;
      if (rule.action === 'allow') {
        if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req.rawInput)) continue;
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
        if (riskLabel === 'admin') {
          continue;
        }
        if ((riskLabel === 'write' || riskLabel === 'delete') && !rule.pathPrefix) {
          continue;
        }
        // Network tools carry arbitrary external destinations/hosts/recipients; never auto-allow
        // them via an unconstrained `{ toolName, action: 'allow' }` rule without explicit scoping.
        if (riskLabel === 'network' && !rule.commandPrefix && !rule.pathPrefix) {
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
          // or unsafe exec/output flags on find/rg/git.
          if (
            allRawCmds.length === 0
            || !allRawCmds.every(
              (c) =>
                (c === prefix || c.startsWith(`${prefix} `))
                && !SHELL_METACHAR_RE.test(c)
                && !/['"]/.test(c)
                && !UNSAFE_FIND_FLAG_RE.test(c)
                && !UNSAFE_RG_FLAG_RE.test(c)
                && !UNSAFE_GIT_FLAG_RE.test(c),
            )
          ) {
            continue;
          }
        } else {
          // For DENY rules, match across ALL extracted/expanded command candidates and walked AST programs
          const { candidates, programs } = getDenyCommandViews();
          const matchedCandidate = candidates.some((c) => {
            const t = c.trim();
            return t === prefix || t.startsWith(`${prefix} `) || t.startsWith(`${prefix}\t`);
          });
          const matchedProgram = !matchedCandidate && programs.some((prog) => this.programMatchesDenyCommandPrefix(prog, prefix));
          if (!matchedCandidate && !matchedProgram) continue;
        }
      }
      if (rule.pathPrefix) {
        const lexPrefix = normalizeCandidatePath(rule.pathPrefix, req.workspaceRoot, homeDir) ?? resolve(req.workspaceRoot, rule.pathPrefix);
        const normPrefix = resolvePathThroughSymlinks(lexPrefix);
        if (rule.action === 'allow') {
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
              return this.pathMatchesPrefix(abs, lexPrefix) && this.pathMatchesPrefix(real, normPrefix);
            }),
          );
          if (!allInside) continue;
        } else {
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
              this.pathMatchesPrefix(abs, lexPrefix)
              || this.pathMatchesPrefix(abs, normPrefix)
              || this.pathMatchesPrefix(real, lexPrefix)
              || this.pathMatchesPrefix(real, normPrefix)
            );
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
  checkNeverRun(
    command: string,
    workspaceRoot?: string,
    rawInput?: Readonly<Record<string, unknown>>,
  ): string | undefined {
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
    if (cmdCandidates.length === 0 && allPrograms.length === 0) return undefined;
    for (const { cwd, programs, assignments } of walkedByCwd) {
      if (hasCatastrophicRmInPrograms(programs, cwd, assignments) || cmdCandidates.some((c) => hasCatastrophicRm(c, cwd))) {
        return 'Blocked by never-run hard safety rail: catastrophic recursive deletion of root or home directory.';
      }
      const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(programs, cwd);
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
    for (const { re, label } of BUILTIN_NEVER_RUN_PATTERNS) {
      if (cmdCandidates.some((c) => re.test(c))) {
        return `Blocked by never-run hard safety rail: ${label}.`;
      }
    }
    if (this.customNeverRun.length > 0) {
      for (const { re, pattern, label } of this.customNeverRun) {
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
      if (astUnread || cmdCandidates.some((c) => OPAQUE_DYNAMIC_EXEC_RE.test(c))) {
        return `Blocked by never-run safety rail: opaque dynamic shell evaluation/pipe cannot be verified against owner never-run rules${astUnread ? ` (${astUnread})` : ''}.`;
      }
    }
    return undefined;
  }

  async evaluate(req: PolicyRequest): Promise<PolicyDecision> {
    // 0. Non-overridable capability & boundary guards (enforced unconditionally EVEN IN YOLO MODE):
    // 0a. MODEL_NEVER: owner-only/self-escalation operations blocked across all modes
    if (isModelNeverCapability(req.toolName, req.rawInput)) {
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
      ...extractCommandCandidatesFromRawInput(req.rawInput, req.command),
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
    // Inspect BOTH `req.command` AND all command-bearing fields in `req.rawInput` (`command`, `cmd`, `script`, `commands`)
    // across BOTH `req.workspaceRoot` AND every candidate working directory from `req.rawInput`.
    const { dirs: candidateCwds } = resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput);
    const cmdCandidates: string[] = [];
    for (const rawCmd of allRawCommands) {
      const neverRunReason = this.checkNeverRun(rawCmd, req.workspaceRoot, req.rawInput);
      if (neverRunReason) {
        return { action: 'deny', reason: neverRunReason, decidedBy: 'rule' };
      }
      for (const expanded of expandShellCommandCandidates(rawCmd, req.workspaceRoot, req.rawInput)) {
        if (!cmdCandidates.includes(expanded)) cmdCandidates.push(expanded);
      }
    }

    // 0e. Product-reach probe: actions touching GoodVibes binaries or ~/.goodvibes state are NEVER auto-approved (even in yolo or just-vibes).
    //     Pass raw commands (never quote-stripped `cmdCandidates`) so `reachesProductPastGate`'s built-in AST walker preserves POSIX quoting boundaries.
    const productReach = reachesProductPastGate({
      toolName: req.toolName,
      workspaceRoot: req.workspaceRoot,
      command: req.command,
      targetPaths: req.targetPaths,
      rawInput: req.rawInput,
      goodvibesHomes: req.goodvibesHomes,
      ...(req.sandboxed !== undefined ? { sandboxed: req.sandboxed } : {}),
    });
    if (productReach.reachesProduct) {
      return {
        action: req.mode === 'plan' ? 'deny' : 'ask',
        reason: `Product-reach guard: ${productReach.reason ?? 'Action reaches GoodVibes internals and requires explicit owner confirmation.'}`,
        decidedBy: 'rule',
        reachesProduct: true,
        ...(req.mode !== 'plan' ? { hardBoundary: true } : {}),
      };
    }

    // 0b. Explicit remembered DENY rules apply before destructive/just-vibes/read fast-paths (unless yolo).
    if (req.mode !== 'yolo') {
      const memDeny = this.matchMemory(req, 'deny', { cmdCandidates, candidateCwds });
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

    const expandedTargetPaths = expandTargetPathsWithRealpath(req.workspaceRoot, req.targetPaths, req.rawInput);
    const expandedCmdPaths = allRawCommands.length > 0
      ? expandCommandPathsForSensitiveCheck(allRawCommands, req.workspaceRoot, req.rawInput)
      : [];
    const touchesSensitivePath =
      expandedTargetPaths.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)))
      || expandedCmdPaths.some((p) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(p)))
      || cmdCandidates.some((c) => SENSITIVE_PATH_PATTERNS.some((re) => re.test(c)));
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

    // 1b. Run-by-itself auto-execution file write rail (`main@0793f5bee:gate/run-by-itself.ts`):
    //     writing shell startup files, git/husky hooks, direnv configs, MCP/hook configs, `.pth` site hooks,
    //     cron/systemd/LaunchAgents units, or files on `$PATH` installs code that runs automatically outside the gate.
    //     Enforced as a hardBoundary rail in `just-vibes`, `jev-decides`, and `ask` (and `deny` in `plan`);
    //     read-only inspection of `~/.bashrc` stays unaffected.
    if (
      req.mode !== 'yolo'
      && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'admin')
    ) {
      const runByItselfTarget = detectRunByItselfMutation(
        req,
        effectiveRiskClass,
        allRawCommands,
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
        return {
          action: 'ask',
          reason: `Modifying auto-execution file "${runByItselfTarget}" installs code that runs automatically outside the gate; confirm with owner.`,
          decidedBy: 'rule',
          hardBoundary: true,
        };
      }
    }

    // 1c. Opaque working directory rail: commands with relative targets or relative redirects after
    //     dynamic/conditional `cd` must require confirmation in all non-YOLO modes (and deny in Plan).
    if (req.mode !== 'yolo' && allRawCommands.length > 0) {
      for (const rawCmd of allRawCommands) {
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
            return {
              action: 'ask',
              reason: `Confirm ${opaqueReason}.`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
        }
      }
    }

    // 2. Plan mode strictly permits safe read-only operations.
    if (req.mode === 'plan') {
      if (effectiveRiskClass === 'read' && !detectUnrecoverableFileOps(req.rawInput)) {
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
      // Every recorded untrusted exposure MUST have retained text in `taintLedger` AND neither
      // `exposure` nor `taintLedger` may have dropped/truncated evidence for this session.
      const allExposuresCovered =
        !this.exposure.isIncomplete(req.sessionId)
        && !this.taintLedger.isIncomplete(req.sessionId)
        && this.taintLedger.hasSources(req.sessionId)
        && exposures.every((e) => this.taintLedger.hasOrigin(req.sessionId, e.surface, e.origin));
      const hasNonEmptyOutgoingField =
        req.outgoingFields !== undefined
        && Object.values(req.outgoingFields).some((v) => typeof v === 'string' && v.trim().length > 0);
      if (hasNonEmptyOutgoingField && allExposuresCovered && allRawCommands.length === 0) {
        try {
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

    // 3. YOLO mode allows everything that passed hard-deny & product-reach rails.
    if (req.mode === 'yolo') {
      return { action: 'allow', reason: 'Allowed in YOLO mode.', decidedBy: 'rule' };
    }

    // 3b. Deterministic hard-boundary rails hoisted to ALL non-YOLO modes (`just-vibes`, `ask`, `jev-decides`):
    //     security monotonicity requires `ask`/`jev-decides` (and remembered allow rules) to NEVER be looser than `just-vibes`.
    if (effectiveRiskClass === 'admin') {
      return { action: 'ask', reason: 'Admin action requires confirmation.', decidedBy: 'rule', hardBoundary: true };
    }
    const unrecoverableFileOp = detectUnrecoverableFileOps(req.rawInput);
    if (unrecoverableFileOp) {
      return {
        action: 'ask',
        reason: `Confirm ${unrecoverableFileOp} (unrecoverable deletion rail).`,
        decidedBy: 'rule',
        hardBoundary: true,
      };
    }
    if (allRawCommands.length > 0) {
      for (const rawCmd of allRawCommands) {
        for (const cwd of candidateCwds) {
          const walked = walkShellCommand(rawCmd, { cwd, readScripts: true });
          const unrecoverable = detectUnrecoverableDeletion(walked.programs);
          if (unrecoverable) {
            return {
              action: 'ask',
              reason: `Confirm ${unrecoverable} (unrecoverable deletion rail).`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
          const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(walked.programs, cwd);
          if (catastrophicSysOp) {
            return {
              action: 'ask',
              reason: `Confirm ${catastrophicSysOp}.`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
          if (walked.tooDeep || walked.scriptTooLarge || walked.unreadReasons.length > 0) {
            const detail = walked.tooDeep
              ? 'command nested too deeply to inspect'
              : walked.scriptTooLarge
                ? 'referenced script exceeds inspection size limit'
                : walked.unreadReasons[0]!;
            return {
              action: 'ask',
              reason: `Confirm uninspectable command (${detail}).`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
        }
      }
    }

    // 3c. Just-Vibes mode allows remaining workspace actions.
    if (req.mode === 'just-vibes') {
      return { action: 'allow', reason: 'Workspace action allowed in Just vibes mode.', decidedBy: 'rule' };
    }

    // 4. Read-only tools are always low-risk when not touching sensitive paths.
    if (effectiveRiskClass === 'read') {
      return { action: 'allow', reason: 'Safe read-only workspace operation.', decidedBy: 'rule' };
    }

    // 5. Remembered user approval rules (never allow-fast-path when polymorphic rawInput carries a differing secondary command)
    const mem = this.matchMemory(req, undefined, { cmdCandidates, candidateCwds });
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
      const allowCacheEligible = effectiveRiskClass !== 'exec';
      let cacheKey: string | undefined;
      if (allowCacheEligible) {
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
        if (
          !res
          || typeof res !== 'object'
          || (res.verdict !== 'allow' && res.verdict !== 'deny' && res.verdict !== 'ask')
          || typeof res.reason !== 'string'
        ) {
          return {
            action: 'ask',
            reason: 'Decision model evaluator returned a malformed verdict; falling back to low autonomy (owner confirmation).',
            decidedBy: 'jev',
            hardBoundary: true,
            fallbackAutonomyLevel: 'low',
            modelUnavailableReason: 'malformed-response',
          };
        }
        const decision: PolicyDecision = res.verdict === 'ask'
          ? {
              action: 'ask',
              reason: res.reason,
              decidedBy: 'jev',
              ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
              ...(res.hardBoundary ? { hardBoundary: true } : {}),
              ...(res.fallbackAutonomyLevel !== undefined ? { fallbackAutonomyLevel: res.fallbackAutonomyLevel } : {}),
              ...(res.modelUnavailableReason !== undefined ? { modelUnavailableReason: res.modelUnavailableReason } : {}),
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
      } catch (err) {
        const modelUnavailableReason = describeModelUnavailableReason(err);
        return {
          action: 'ask',
          reason: `Decision model evaluator unavailable (${modelUnavailableReason}); falling back to low autonomy (owner confirmation).`,
          decidedBy: 'jev',
          hardBoundary: true,
          fallbackAutonomyLevel: 'low',
          modelUnavailableReason,
        };
      }
    }

    // Fail-safe when no System One model is configured: fall back cleanly to low autonomy (owner confirmation).
    return {
      action: 'ask',
      reason: `No decision model is configured; falling back to low autonomy — confirm ${req.toolName} (${effectiveRiskClass}).`,
      decidedBy: 'jev',
      fallbackAutonomyLevel: 'low',
      modelUnavailableReason: 'unconfigured',
    };
  }
}
