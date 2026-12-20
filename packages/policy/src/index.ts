import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { ApprovalScope, AutonomyLevel, PermissionMode, RiskClass } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { assertWithinWorkspace, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import {
  applyCalibratedRecordsToStakesPorts,
  applyCalibrationToStakesPorts,
  loadActiveCalibrationRecord,
  loadAllActiveCalibrationRecords,
  stripCalibratedBands,
} from './calibration.ts';
import { ExposureTracker } from './exposure.ts';
import {
  GATE_CALIBRATION_RECORD,
  type GateCalibrationRecord,
} from './gate-calibration-record.ts';
import { describeModelUnavailableReason } from './gate-reading.ts';
import {
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  type ManagedPolicy,
} from './managed-policy.ts';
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
  buildShellAssignedVarMap,
  createSameCommandWriteState,
  expandShellAssignedVars,
  lineHasOrderedMatch,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  recordProgramWriteRedirects,
  recordProgramWritesForScriptCheck,
  shellQuoteArgv,
  wasPathWrittenInCommand,
} from './product-reach-paths.ts';
import { analyzeSedScript, classifyBsdInPlaceSecondPositional } from './product-reach-interpreters.ts';
import {
  parseSearchPath,
  writesRunByItself,
} from './run-by-itself.ts';
import {
  expandShellBraces,
  inspectShellSendRecipients,
  REDIRECT_FD_PREFIX_RE,
  shellGlobMatches,
  stripRedirectFdPrefix,
  walkShellCommand,
  type ShellWord,
  type WalkedProgram,
} from './shell-ast/index.ts';
import { resolvePathFollowSymlinks } from './shell-ast/walk-paths.ts';
import {
  checkOwnerApproval,
  describeContentTaint,
  exactMatchFieldsForOutgoing,
  findContentTaint,
  grantOwnerApproval as mintOwnerApproval,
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
  GATE_CALIBRATION_FILENAME,
  GATE_CALIBRATION_RECORD,
  type GateCalibrationBands,
  type GateCalibrationRecord,
} from './gate-calibration-record.ts';
export {
  applyCalibratedRecordsToStakesPorts,
  applyCalibrationToStakesPorts,
  extractCalibratedBandsFromRecord,
  findLocalCalibrationRecord,
  fitEmpiricalYesNoBand,
  gateDecisionsCalibrated,
  loadActiveCalibrationRecord,
  loadAllActiveCalibrationRecords,
  loadLocalCalibrationRecords,
  resolveCalibrationStorePath,
  resolveGateCalibrationPath,
  saveGateCalibrationRecord,
  saveLocalCalibrationRecord,
  selectCalibrationRecordForTarget,
  stripCalibratedBands,
  type ApplyCalibrationOptions,
  type CalibrationSample,
  type DecisionTarget,
  type EmpiricalCalibrationMetrics,
  type LoadActiveCalibrationOptions,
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
export {
  AUTONOMY_LEVEL_RANK,
  DEFAULT_MAX_MANAGED_POLICY_BYTES,
  LINUX_MANAGED_POLICY_PATH,
  MACOS_MANAGED_JSON_PATH,
  MACOS_MANAGED_PLIST_PATH,
  ManagedPolicyError,
  ManagedPolicyLimitsSchema,
  ManagedPolicySchema,
  PERMISSION_MODE_RANK,
  WINDOWS_MANAGED_POLICY_PATH,
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  getManagedPolicyPaths,
  isDriverAllowedByManagedPolicy,
  loadManagedPolicy,
  loadManagedPolicyWithSource,
  parseManagedPolicyObject,
  parseXmlPlist,
  type LoadManagedPolicyOptions,
  type LoadedManagedPolicy,
  type ManagedPolicy,
  type ManagedPolicyErrorCode,
  type ManagedPolicyLimits,
} from './managed-policy.ts';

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
      readonly isolateNetwork?: boolean | undefined;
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
      readonly isolateNetwork?: boolean | undefined;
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
    readonly isolateNetwork?: boolean | undefined;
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
  const braceRes = expandShellBraces(cleaned, 64);
  if (braceRes.truncated) {
    // Huge brace range (e.g. `/{a..z}{a..z}`, `../{a1,...,a65,.}`, `cd / && rm -rf {a1,...,a65,.}`, `{a1,...,a65,/}`):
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
    const hadWildcard = /^(?:\*+\/*)+$/.test(candidate) || /(?:\/+\*+)+\/*$/.test(candidate);
    if (/^(?:\*+\/*)+$/.test(candidate)) {
      candidate = cwd;
    } else if (/(?:\/+\*+)+\/*$/.test(candidate)) {
      candidate = candidate.replace(/(?:\/+\*+)+\/*$/, '') || '/';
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
  for (const variant of braceRes.values) {
    if (checkSingleVariant(variant)) return true;
  }
  return false;
}

function collectCombinedShellAssignments(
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
): boolean {
  if (isCatastrophicRmTargetPath(rawTarget, cwd, homeDir)) return true;
  const exp = expandShellAssignedVars(rawTarget, assignedMap, homeDir, cwd);
  if (exp.values.some((cand) => isCatastrophicRmTargetPath(cand, cwd, homeDir))) {
    return true;
  }
  if (built) {
    if (exp.truncated || exp.hasOpaqueAssignedVar || exp.hasUnresolvedVar || exp.hasUnsupportedExpansion) return true;
    if (exp.values.some((cand) => cand.includes('$') || cand.includes('`'))) {
      return true;
    }
  }
  return false;
}

interface ExpandedArgToken {
  readonly value: string;
  readonly built: boolean;
  readonly unresolved: boolean;
  readonly canSplit: boolean;
  readonly argIdx: number;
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

function expandProgramArgCandidates(
  prog: WalkedProgram,
  assignedMap: ReadonlyMap<string, readonly string[]>,
  homeDir: string,
  cwd: string,
): { readonly combos: readonly (readonly ExpandedArgToken[])[]; readonly truncated: boolean } {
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
      built: false,
      unresolved: false,
      canSplit: false,
      argIdx: idx,
    }));
    return { combos: [single], truncated: false };
  }

  const MAX_COMBOS = 16;
  let combos: ExpandedArgToken[][] = [[]];
  let truncated = false;
  for (let idx = 0; idx < prog.args.length; idx += 1) {
    const tok = prog.args[idx]!;
    const word = prog.words[idx + 1];
    const built = word?.built ?? false;
    let choices: ExpandedArgToken[][];
    if (!built) {
      choices = [[{ value: tok, built: false, unresolved: false, canSplit: false, argIdx: idx }]];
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
      const pushChoice = (items: ExpandedArgToken[]): void => {
        const key = items.map((it) => `${it.unresolved ? 'U' : 'C'}:${it.value}`).join('\0');
        if (seenKey.has(key)) return;
        seenKey.add(key);
        choices.push(items);
      };
      for (const v of exp.values) {
        if (v.includes('$') || v.includes('`')) continue;
        if (canSplit) {
          const parts = v.trim().split(/\s+/).filter(Boolean);
          pushChoice(parts.map((p) => ({ value: p, built: false, unresolved: false, canSplit: false, argIdx: idx })));
        } else {
          pushChoice([{ value: v, built: false, unresolved: false, canSplit: false, argIdx: idx }]);
        }
      }
      if (unresolved || choices.length === 0) {
        pushChoice([{ value: tok, built: true, unresolved: true, canSplit, argIdx: idx }]);
      }
    }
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
  return { combos, truncated };
}

function hasCatastrophicRmInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
  rawCommand?: string,
): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  const rawBraceTokens =
    rawCommand && rawCommand.includes('{') && rawCommand.includes('}')
      ? rawCommand.trim().split(/\s+/).filter((tok) => tok.includes('{') && tok.includes('}'))
      : [];
  for (const prog of programs) {
    if (prog.program !== 'rm') continue;
    const cwd = prog.cwd || defaultCwd;
    const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
    if (expanded.truncated) return true;
    for (const combo of expanded.combos) {
      let hasRecursive = false;
      let hasUnresolvedSplittablePreDash = false;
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
        if (!afterDoubleDash && item.unresolved) {
          if (item.canSplit) hasUnresolvedSplittablePreDash = true;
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
      if (hasUnresolvedSplittablePreDash) return true;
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
      if (hasRecursive && rawBraceTokens.length > 0) {
        for (const rawTok of rawBraceTokens) {
          if (targetIsCatastrophicOrUnresolvableDynamic(rawTok, false, cwd, homeDir, assignedMap)) {
            return true;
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
        && hasRecursive
        && targets.some((t) => {
          const cleaned = t.value.trim().replace(/^["']|["']$/g, '');
          return Boolean(cleaned) && (t.built || !cleaned.startsWith('/') || /[*?[{]|[@+!]\(/.test(cleaned));
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasCatastrophicRm(command: string, defaultCwd = process.cwd()): boolean {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const savedParams: string[] = [];
  const withSavedParams = command.includes('${') && command.includes('}')
    ? command.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}/g, (m) => {
        const idx = savedParams.length;
        savedParams.push(m);
        return `__GV_PARAM_${idx}__`;
      })
    : command;
  const normalized = withSavedParams
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_PARAM_(\d+)__/g, (_, idx: string) => savedParams[Number.parseInt(idx, 10)] ?? '');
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
        if (matchesBoolLongOpt(tok, '--recursive', 3)) hasRecursive = true;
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
      const real = resolvePathThroughSymlinks(norm);
      return real === '/dev' || real.startsWith('/dev/');
    } catch {
      return false;
    }
  };
  const braceRes = expandShellBraces(cleaned, 64);
  if (
    braceRes.truncated
    && (cleaned.includes('/dev') || cleaned.includes('..') || cleaned.startsWith('{') || isDevDir(cwd))
  ) {
    return true;
  }
  const matchesBlockDevice = (target: string): boolean => {
    if (RAW_BLOCK_DEVICE_PATH_RE.test(target)) return true;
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
  for (const variant of braceRes.values) {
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
        const real = resolvePathThroughSymlinks(norm);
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

function hasCatastrophicChmod(command: string, defaultCwd = process.cwd()): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const savedParams: string[] = [];
  const withSavedParams = command.includes('${') && command.includes('}')
    ? command.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*[^}]*\}/g, (m) => {
        const idx = savedParams.length;
        savedParams.push(m);
        return `__GV_PARAM_${idx}__`;
      })
    : command;
  const normalized = withSavedParams
    .replace(/\$\(/g, ' ; ')
    .replace(/[()`{}]/g, ' ; ')
    .replace(/__GV_PARAM_(\d+)__/g, (_, idx: string) => savedParams[Number.parseInt(idx, 10)] ?? '');
  for (const seg of normalized.split(/(?:&&|\|\||[;|\r\n])/)) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    const chmodIdx = tokens.findIndex((t) => t === 'chmod' || t === '/bin/chmod' || t === '/usr/bin/chmod');
    if (chmodIdx < 0) continue;
    let recursive = false;
    let hasReference = false;
    let afterDash = false;
    const positionals: string[] = [];
    for (let i = chmodIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!afterDash && tok === '--') { afterDash = true; continue; }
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
    if (recursive && hasReference && positionals.length >= 1) {
      if (positionals.some((t) => isCatastrophicRmTargetPath(t, defaultCwd, homeDir))) {
        return 'recursively copying arbitrary permissions onto / or home directory with chmod --reference';
      }
    }
    if (recursive && !hasReference && positionals.length >= 2) {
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

function hasCatastrophicSystemOpInPrograms(
  programs: readonly WalkedProgram[],
  defaultCwd: string,
  assignments: readonly string[] = [],
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env);
  for (const prog of programs) {
    const p = prog.program;
    const cwd = prog.cwd || defaultCwd;
    // Check output redirections onto raw block devices (`> /dev/sda`, `>| /dev/sda`, `>> /dev/mmcblk0`, `&> /dev/nvme0n1`, `>& /dev/sda`, `{fd}> /dev/sda`)
    for (const r of prog.redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        if (isRawBlockDeviceTargetOrDynamic(r.target.value, r.target.built, cwd, homeDir, assignedMap)) {
          return 'redirecting output onto a raw block device';
        }
      }
    }
    if (p === 'chmod') {
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        return 'recursively wiping permissions on / or home directory with chmod';
      }
      for (const combo of expanded.combos) {
        let recursive = false;
        let hasReference = false;
        let hasUnresolvedSplittablePreDash = false;
        const unresolvedPreDashArgIndices: number[] = [];
        let afterDash = false;
        const positionals: Array<{ readonly value: string; readonly built: boolean; readonly argIdx: number }> = [];
        for (let idx = 0; idx < combo.length; idx += 1) {
          const item = combo[idx]!;
          const tok = item.value;
          const built = item.built;
          if (!afterDash && !item.unresolved && tok === '--') { afterDash = true; continue; }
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
          return 'recursively wiping permissions on / or home directory with chmod';
        }
        const checkChmodPositionals = (
          posList: ReadonlyArray<{ readonly value: string; readonly built: boolean; readonly argIdx: number }>,
          isRef: boolean,
        ): string | undefined => {
          if (isRef && posList.length >= 1) {
            if (
              posList.some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
            ) {
              return 'recursively copying arbitrary permissions onto / or home directory with chmod --reference';
            }
          }
          if (!isRef && posList.length >= 2) {
            const modeArg = posList[0]!;
            const modeKind = isCatastrophicChmodMode(modeArg.value);
            const modeIsDynamic = modeArg.built && (() => {
              const modeExp = expandShellAssignedVars(modeArg.value, assignedMap, homeDir, cwd);
              return (
                modeExp.truncated
                || modeExp.hasOpaqueAssignedVar
                || modeExp.hasUnresolvedVar
                || modeExp.hasUnsupportedExpansion
                || modeExp.values.some((m) => m.includes('$') || m.includes('`') || isCatastrophicChmodMode(m) !== null)
              );
            })();
            if (
              (modeKind || modeIsDynamic)
              && posList.slice(1).some((t) => targetIsCatastrophicOrUnresolvableDynamic(t.value, t.built, cwd, homeDir, assignedMap))
            ) {
              return modeKind === 'world-writable'
                ? 'recursively making / or home directory world-writable with chmod'
                : 'recursively wiping permissions on / or home directory with chmod';
            }
          }
          return undefined;
        };
        if (recursive) {
          const hit = checkChmodPositionals(positionals, hasReference);
          if (hit) return hit;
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
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        for (let ti = 0; ti < prog.args.length; ti += 1) {
          const rawArg = prog.args[ti]!;
          const rawBuilt = Boolean(prog.words[ti + 1]?.built);
          if (isRawBlockDeviceTargetOrDynamic(rawArg, rawBuilt, cwd, homeDir, assignedMap)) {
            return 'writing directly to a raw block device with tee';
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
            return 'writing directly to a raw block device with tee';
          }
        }
      }
    }
    if (p === 'dd') {
      const isDevCwd = (() => {
        const norm = resolve(cwd);
        if (norm === '/dev' || norm.startsWith('/dev/')) return true;
        try {
          const real = resolvePathThroughSymlinks(norm);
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
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        for (let di = 0; di < prog.args.length; di += 1) {
          if (checkDdOperand(prog.args[di]!, Boolean(prog.words[di + 1]?.built), true)) {
            return 'overwriting a raw block device with dd';
          }
        }
      }
      for (const combo of expanded.combos) {
        for (const item of combo) {
          if (checkDdOperand(item.value, item.built, item.unresolved)) {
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
      const expanded = expandProgramArgCandidates(prog, assignedMap, homeDir, cwd);
      if (expanded.truncated) {
        return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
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
          if (item.unresolved) {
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
                  if (wItem.unresolved) {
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
              return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
            }
            const cleaned = sp.value.trim().replace(/^["']|["']$/g, '');
            if (prog.cwdOpaque === true && cleaned && (sp.built || !cleaned.startsWith('/'))) {
              return 'recursively deleting files under an opaque working directory with find -delete / -exec rm';
            }
            const spExpanded = expandShellAssignedVars(cleaned, assignedMap, homeDir, cwd);
            for (const expVal of spExpanded.values) {
              const braceRes = expandShellBraces(expVal, 64);
              if (
                braceRes.truncated
                && (expVal.startsWith('/') || expVal.startsWith('{') || expVal.includes('..') || CATASTROPHIC_FIND_SYSTEM_DIRS.has(resolve(cwd)))
              ) {
                return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
              }
              for (const variant of braceRes.values) {
                const resolvedSp = normalizeCandidatePath(variant, cwd, homeDir) ?? resolve(cwd, variant);
                const normSp = resolvedSp.length > 1 ? resolvedSp.replace(/\/+$/, '') : resolvedSp;
                let realSp = normSp;
                try {
                  realSp = resolvePathThroughSymlinks(normSp);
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
                  return 'recursively deleting files under root, home, or a system directory with find -delete / -exec rm';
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

function splitGitSubcommandOptions(
  sub: string | undefined,
  subArgs: readonly string[],
): { readonly optionArgs: readonly string[]; readonly pathArgs: readonly string[]; readonly hasDoubleDash: boolean } {
  const GIT_SUB_VAL_LONGS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['--exclude']),
    reset: new Set(['--pathspec-from-file']),
    checkout: new Set(['--conflict', '--pathspec-from-file', '--unified', '--inter-hunk-context', '--orphan']),
    switch: new Set(['--create', '--force-create', '--conflict', '--orphan']),
    restore: new Set(['--source', '--conflict', '--unified', '--inter-hunk-context', '--pathspec-from-file']),
    branch: new Set(['--sort', '--format', '--points-at', '--contains', '--no-contains', '--merged', '--no-merged']),
    push: new Set(['--repo', '--receive-pack', '--exec', '--push-option']),
    worktree: new Set([]),
  };
  const GIT_SUB_VAL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['e']),
    checkout: new Set(['b', 'B', 'U']),
    switch: new Set(['c', 'C']),
    restore: new Set(['s', 'U']),
    push: new Set(['o']),
  };
  const GIT_SUB_BOOL_LONGS = new Set([
    '--force', '--hard', '--merge', '--keep', '--soft', '--mixed', '--quiet', '--verbose',
    '--dry-run', '--no-dry-run', '--staged', '--no-staged', '--worktree', '--no-worktree',
    '--delete', '--all', '--mirror', '--prune', '--tags', '--atomic', '--set-upstream',
    '--discard-changes', '--detach', '--guess', '--no-guess', '--ignore-other-worktrees',
    '--track', '--no-track', '--progress', '--no-progress', '--help',
  ]);
  const GIT_SUB_BOOL_SHORTS: Readonly<Record<string, ReadonlySet<string>>> = {
    clean: new Set(['d', 'f', 'i', 'n', 'q', 'x', 'X']),
    reset: new Set(['q', 'p', 'N']),
    checkout: new Set(['q', 'f', 'm', 'l', 't', 'd', 'p']),
    switch: new Set(['f', 'm', 'q', 'd', 't']),
    restore: new Set(['S', 'W', 'q', 'p', 'm', '2', '3']),
    branch: new Set(['d', 'D', 'f', 'a', 'r', 'v', 'q', 'm', 'M', 'c', 'C', 'l', 't', 'u']),
    push: new Set(['f', 'd', 'q', 'v', 'u', 'n', '4', '6']),
    worktree: new Set(['f', 'q']),
  };
  const valLongs = sub ? GIT_SUB_VAL_LONGS[sub] : undefined;
  const valShorts = sub ? GIT_SUB_VAL_SHORTS[sub] : undefined;
  const boolShorts = sub ? GIT_SUB_BOOL_SHORTS[sub] : undefined;

  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const word = subArgs[i]!;
    if (word === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      return {
        optionArgs: subArgs.slice(0, i),
        pathArgs: subArgs.slice(i + 1),
        hasDoubleDash: true,
      };
    }
    prevFlagCouldTakeValue = false;
    if (!word.startsWith('-') || word === '-') continue;
    if (word.startsWith('--')) {
      if (!word.includes('=')) {
        if (valLongs?.has(word)) {
          if (i + 1 < subArgs.length) i += 1;
        } else if (!GIT_SUB_BOOL_LONGS.has(word)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (valShorts?.has(ch)) {
        if (pos === word.length - 1 && i + 1 < subArgs.length) i += 1;
        break;
      }
      if (!boolShorts?.has(ch)) {
        prevFlagCouldTakeValue = true;
        break;
      }
    }
  }
  return { optionArgs: subArgs, pathArgs: [], hasDoubleDash: false };
}

/**
 * Deterministic AST unrecoverable-deletion rail (lifted from v3 `platform/gate/unrecoverable-commands.ts`):
 * flags destructive data/history-losing commands that cannot be reversed via git/trash,
 * requiring confirmation even in `just-vibes` (`max`) mode.
 */
export function detectUnrecoverableDeletion(
  programs: readonly WalkedProgram[],
  assignments: readonly string[] = [],
): string | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const assignedMap = assignments.length > 0
    ? buildShellAssignedVarMap(collectCombinedShellAssignments(assignments, programs), process.env)
    : undefined;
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
    if (p === 'find') {
      if (args.includes('-delete')) {
        return 'permanent bulk deletion via "find -delete"';
      }
      if (assignedMap) {
        const exp = expandProgramArgCandidates(prog, assignedMap, homeDir, prog.cwd || process.cwd());
        if (exp.combos.some((combo) => combo.some((it) => it.value === '-delete'))) {
          return 'permanent bulk deletion via "find -delete"';
        }
      }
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
      const { optionArgs, pathArgs, hasDoubleDash } = splitGitSubcommandOptions(sub, subArgs);
      const has = (...flags: string[]) => optionArgs.some((word) => flags.includes(word));
      const hasGitBoolOpt = (fullOpt: string, minPrefixLen: number): boolean =>
        optionArgs.some((word) => matchesBoolLongOpt(word, fullOpt, minPrefixLen));
      const shortFlag = (letter: string, stopBeforeChars?: ReadonlySet<string>) =>
        optionArgs.some((word) => {
          if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return false;
          for (let pos = 1; pos < word.length; pos += 1) {
            const ch = word[pos]!;
            if (ch === letter) return true;
            if (!/[A-Za-z]/.test(ch) || stopBeforeChars?.has(ch)) return false;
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
      if (sub === 'reset' && (hasGitBoolOpt('--hard', 3) || hasGitBoolOpt('--merge', 4) || hasGitBoolOpt('--keep', 3))) {
        return 'unrecoverable working-tree reset via "git reset"';
      }
      if (
        sub === 'checkout'
        && (
          hasDoubleDash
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
          has('-f', '-C', '--force')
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
      if (
        sub === 'branch'
        && (
          shortFlag('D')
          || ((hasGitBoolOpt('--delete', 3) || shortFlag('d')) && (hasGitBoolOpt('--force', 6) || shortFlag('f')))
        )
      ) {
        return 'unrecoverable branch deletion via "git branch -D"';
      }
      if (sub === 'stash' && (optionArgs[0] === 'drop' || optionArgs[0] === 'clear')) {
        return `unrecoverable stash loss via "git stash ${optionArgs[0]}"`;
      }
      if (sub === 'worktree' && optionArgs[0] === 'remove' && (hasGitBoolOpt('--force', 3) || shortFlag('f'))) {
        return 'unrecoverable worktree removal via "git worktree remove --force"';
      }
      if (
        sub === 'push'
        && (
          has('-f', '-d')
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
  'push', 'reset', 'clean', 'restore', 'checkout', 'switch', 'branch', 'rebase', 'filter-branch',
  'config', 'remote', 'tag', 'merge', 'cherry-pick', 'am', 'apply', 'submodule', 'maintenance',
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

/**
 * Linear-time O(N) extractor for `find ... -exec[dir] <cmd> ;` / `\;` / `{} +` bodies
 * (replaces quadratic backtracking `FIND_EXEC_RE` on repeated `-exec` without terminators).
 */
function extractFindExecBodiesLinear(cmd: string): string[] {
  if (!/\bfind\b/.test(cmd) || !cmd.includes('-exec')) return [];
  const results: string[] = [];
  const tokenRe = /\S+/g;
  let sawFind = false;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cmd)) !== null) {
    const tok = m[0]!;
    if (tok === ';' || tok === '&&' || tok === '||' || tok === '|') {
      sawFind = false;
      continue;
    }
    if (!sawFind) {
      const clean = tok.replace(/^["']|["']$/g, '');
      const base = basename(clean).toLowerCase();
      if (base === 'find') sawFind = true;
      continue;
    }
    if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
      const bodyTokens: string[] = [];
      let terminated = false;
      while ((m = tokenRe.exec(cmd)) !== null) {
        const t = m[0]!;
        if (t === ';' || t === '\\;') {
          terminated = true;
          break;
        }
        if (t === '+' && bodyTokens.length > 0 && bodyTokens[bodyTokens.length - 1] === '{}') {
          terminated = true;
          break;
        }
        if (t.endsWith(';') && t.length > 1 && !t.endsWith('\\;')) {
          bodyTokens.push(t.slice(0, -1));
          terminated = true;
          break;
        }
        if (t.endsWith('\\;') && t.length > 2) {
          bodyTokens.push(t.slice(0, -2));
          terminated = true;
          break;
        }
        bodyTokens.push(t);
      }
      if (terminated && bodyTokens.length > 0) {
        results.push(bodyTokens.join(' '));
      }
      if (!terminated) break;
    }
  }
  return results;
}

const SUBSHELL_RE = /\$\(([^()]+)\)|`([^`]+)`|\(([^()]+)\)|\{\s*([^{}]+?)\s*;?\s*\}/g;
const LOCAL_SCRIPT_INVOCATION_RE = /(?:^|[;&|\r\n]\s*)(?:(?:(?:\/[\w./-]+\/)?(?:sh|bash|zsh|dash|ksh|source|\.)(?:\s+-[a-zA-Z]+)*)\s+|\.\/)(["']?)([^\s;&|'"`<>()]+)\1/g;
const OPAQUE_DYNAMIC_EXEC_RE =
  /\b(?:eval\s+["']?\$|(?:sh|bash|zsh|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*\s+["']?\$)|\|\s*(?:\/[^\s;|&]*\/)?(?:sh|bash|zsh|dash|ksh|python\d*(?:\.\d+)?t?|pypy\d*(?:\.\d+)?|node(?:js)?\d*(?:\.\d+)?|bun|deno|ruby\d*(?:\.\d+)?|perl\d*(?:\.\d+)?|php\d*(?:\.\d+)?|lua(?:jit)?\d*(?:\.\d+)?)\b/;

const RAW_BLOCK_DEV_SUFFIX_SRC = '\\/dev\\/(?:sd[a-z]\\d*|nvme\\d+n\\d+(?:p\\d+)?|hd[a-z]\\d*|vd[a-z]\\d*|xvd[a-z]\\d*|mmcblk\\d+(?:p\\d+)?|r?disk\\d+(?:s\\d+)?|loop\\d+|md\\d+|dm-\\d+)';
const DD_HEAD_RE = /\bdd\b/;
const DD_OF_RAW_DEV_RE = new RegExp(`\\bof=${RAW_BLOCK_DEV_SUFFIX_SRC}`);
const TEE_HEAD_RE = /\btee\b/;
const TEE_RAW_DEV_RE = new RegExp(`\\s${RAW_BLOCK_DEV_SUFFIX_SRC}(?=$|[\\s;|&)])`);

const BUILTIN_NEVER_RUN_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  { test: (s) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(s), label: 'shell fork bomb' },
  { test: (s) => /\bmkfs(?:\.[a-z0-9]+)?\b/.test(s), label: 'formatting a filesystem with mkfs' },
  {
    test: (s) => s.includes('/dev/') && lineHasOrderedMatch(s, DD_HEAD_RE, DD_OF_RAW_DEV_RE),
    label: 'overwriting a raw block device with dd',
  },
  {
    test: (s) => s.includes('/dev/') && new RegExp(`(?:&>>?|>>?|>\\||<>)\\s*${RAW_BLOCK_DEV_SUFFIX_SRC}`).test(s),
    label: 'redirecting output onto a raw block device',
  },
  {
    test: (s) => s.includes('/dev/') && lineHasOrderedMatch(s, TEE_HEAD_RE, TEE_RAW_DEV_RE),
    label: 'writing directly to a raw block device with tee',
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
    for (const inner of extractFindExecBodiesLinear(cur)) {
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

const DESTRUCTIVE_RM_RE =
  /\brm\s+(?:(?:-[a-zA-Z]*[rR][a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*[rR])[a-zA-Z]*|(?:-(?:r|R)|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?)\s+(?:-f|--f(?:o(?:r(?:c(?:e)?)?)?)?)|(?:-f|--f(?:o(?:r(?:c(?:e)?)?)?)?)\s+(?:-(?:r|R)|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?))(?:\s+--)?\s+(?:\/|(?:~|\$HOME|\$\{HOME\}|\.\.)(?=$|[\s/;|&)]))/;
const GIT_PUSH_HEAD_RE = /\bgit\s+push\b/;
const GIT_FORCE_FLAG_RE = /(?:--for(?:c(?:e(?:-[a-z-]+)?)?)?|-f\b)/;
const CURL_WGET_HEAD_RE = /\b(?:curl|wget)\b/;
const PIPE_SHELL_TAIL_RE = /\|\s*(?:sh|bash|zsh)\b/;
const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{ readonly test: (s: string) => boolean; readonly label: string }> = [
  {
    test: (s) => DESTRUCTIVE_RM_RE.test(s),
    label: 'recursive forced deletion outside workspace',
  },
  {
    test: (s) => lineHasOrderedMatch(s, GIT_PUSH_HEAD_RE, GIT_FORCE_FLAG_RE),
    label: 'force-pushing Git history',
  },
  {
    test: (s) => /\bgit\s+reset\s+--h(?:a(?:r(?:d)?)?)?\b/.test(s),
    label: 'hard-resetting Git working tree',
  },
  {
    test: (s) => s.includes('|') && lineHasOrderedMatch(s, CURL_WGET_HEAD_RE, PIPE_SHELL_TAIL_RE),
    label: 'piping remote script directly into shell',
  },
  {
    test: (s) => /\b(?:mkfs|dd\s+if=|shutdown|reboot|chmod\s+(?:-R|--rec(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)\s+777\s+\/)/.test(s),
    label: 'destructive system-level command',
  },
];

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\s/"'=<>(`;|&:])\.ssh(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.aws(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gnupg(?:\/|$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.env(?:\.[a-zA-Z0-9_.-]*)?(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.git\/(?:hooks\/|config(?=$|[\s"';|&><)`*?[\]{}]))/i,
  /(?:^|[\s/"'=<>(`;|&:])\.gitconfig(?=$|[\s"';|&><)`*?[\]{}])/i,
  /(?:^|[\s/"'=<>(`;|&:])\.config\/git\/config(?=$|[\s"';|&><)`*?[\]{}])/i,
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
const UNSAFE_FIND_FLAG_TAIL_RE = /\s(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)\b)/;
const UNSAFE_RG_FLAG_TAIL_RE = /\s--pre(?:-glob)?(?:=|\s|$)/;
const UNSAFE_GIT_LONG_FLAG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--output', 5],
  ['--ext-diff', 6],
  ['--open-files-in-pager', 6],
  ['--sendmail-cmd', 6],
  ['--to-cmd', 5],
  ['--cc-cmd', 5],
  ['--header-cmd', 6],
  ['--extcmd', 5],
  ['--exec', 4],
  ['--exec-path', 7],
  ['--upload-pack', 4],
  ['--receive-pack', 5],
  ['--browser', 5],
  ['--tool', 5],
  ['--httpd', 5],
  ['--template', 5],
];
const UNSAFE_GO_FLAG_TAIL_RE = /\s(?:--?(?:exec|toolexec|overlay|modfile)(?:=|\s|$)|-C(?:\s|\S|$))/;
const UNSAFE_PKG_RUNNER_FLAG_TAIL_RE =
  /\s(?:--(?:userconfig|globalconfig|shell|script-shell|onload-script|prefix|dir|cwd|workspace|workspaces|filter|config|preload|require)(?:=|\s|$)|--config\.(?:script-shell|shell|userconfig|globalconfig|onload-script)(?:=|\s|$)|-[CwFr](?:\s|\S|$))/i;
const UNSAFE_CARGO_FLAG_TAIL_RE = /\s(?:--(?:config|manifest-path|target-dir)(?:=|\s|$)|-C(?:\s|\S|$))/;

function hasUnsafeGitFlagInLine(cmd: string): boolean {
  if (!/\bgit\b/.test(cmd)) return false;
  for (const line of cmd.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    const gitIdx = tokens.findIndex((t) => basename(t) === 'git');
    if (gitIdx < 0) continue;
    for (let i = gitIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === '--') break;
      if (!tok.startsWith('-') || tok === '-') continue;
      if (tok.startsWith('--')) {
        if (UNSAFE_GIT_LONG_FLAG_SPECS.some(([full, min]) => matchesLongOpt(tok, full, min))) {
          return true;
        }
        continue;
      }
      if (tok === '-c' || tok.startsWith('-c') || /^-[A-Za-z]*O/.test(tok)) {
        return true;
      }
    }
  }
  return false;
}

function hasUnsafeReadOnlyFlags(cmd: string): boolean {
  return (
    lineHasOrderedMatch(cmd, /\bfind\b/, UNSAFE_FIND_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\brg\b/, UNSAFE_RG_FLAG_TAIL_RE)
    || hasUnsafeGitFlagInLine(cmd)
    || lineHasOrderedMatch(cmd, /\bgo\b/, UNSAFE_GO_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\b(?:npm|pnpm|yarn|bun)\b/, UNSAFE_PKG_RUNNER_FLAG_TAIL_RE)
    || lineHasOrderedMatch(cmd, /\bcargo\b/, UNSAFE_CARGO_FLAG_TAIL_RE)
  );
}

const SENSITIVE_GLOB_SINGLE_SEGMENTS: readonly string[] = [
  '.ssh', '.aws', '.gnupg', '.env', '.env.local', '.kube', '.docker', '.azure',
  '.npmrc', '.netrc', '.pgpass', '.pypirc', '.git-credentials', '.gitconfig', '.bash_history',
  '.zsh_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
  '.password-store', '.yarnrc', '.yarnrc.yml', 'goodvibes.db', 'daemon.json', 'secrets.enc', 'secrets.key',
];
const SENSITIVE_GLOB_SEGMENT_PAIRS: readonly (readonly string[])[] = [
  ['.git', 'hooks'],
  ['.git', 'config'],
  ['.config', 'git', 'config'],
  ['.config', 'gh'],
  ['.config', 'gcloud'],
  ['.config', 'op'],
  ['.config', 'hub'],
  ['.config', 'git', 'credentials'],
  ['.local', 'share', 'keyrings'],
  ['.cargo', 'credentials'],
  ['.cargo', 'credentials.toml'],
  ['.gem', 'credentials'],
  ['etc', 'shadow'],
  ['etc', 'master.passwd'],
];

function posixGlobMatchesSensitiveSegment(patternSeg: string, targetSeg: string): boolean {
  if (targetSeg.startsWith('.') && !patternSeg.startsWith('.')) return false;
  return shellGlobMatches(patternSeg.toLowerCase(), targetSeg.toLowerCase());
}

function extglobSegmentToConservativeGlobs(seg: string): string[] {
  if (!/[@+!*?]\(/.test(seg)) return [seg];
  let collapsed = seg;
  for (let pass = 0; pass < 8 && /[@+!*?]\([^()]*\)/.test(collapsed); pass += 1) {
    collapsed = collapsed.replace(/[@+!*?]\([^()]*\)/g, '*');
  }
  if (/[@+!*?]\(/.test(collapsed)) {
    collapsed = collapsed.replace(/[@+!*?]\(.*/g, '*');
  }
  const out = [collapsed];
  if (/^[@+!*?]\(/.test(seg)) {
    out.push(`.${collapsed}`);
  }
  return out;
}

const SENSITIVE_KEY_EXTENSIONS: readonly string[] = ['pem', 'key', 'p12', 'pfx'];

function segmentMatchesSensitiveGlob(seg: string): boolean {
  for (const globSeg of extglobSegmentToConservativeGlobs(seg)) {
    if (SENSITIVE_GLOB_SINGLE_SEGMENTS.some((target) => posixGlobMatchesSensitiveSegment(globSeg, target))) {
      return true;
    }
    const dotIdx = globSeg.lastIndexOf('.');
    if (dotIdx >= 0) {
      const extPat = globSeg.slice(dotIdx + 1).toLowerCase();
      if (extPat && SENSITIVE_KEY_EXTENSIONS.some((ext) => shellGlobMatches(extPat, ext))) {
        return true;
      }
    }
  }
  return false;
}

function pathMatchesSensitivePattern(rawPath: string): boolean {
  if (SENSITIVE_PATH_PATTERNS.some((re) => re.test(rawPath))) return true;
  const braceRes = rawPath.includes('{') && rawPath.includes('}') ? expandShellBraces(rawPath, 64) : { values: [rawPath], truncated: false };
  if (braceRes.truncated) {
    // Truncated brace expansion touching dotfiles, extensions, wildcards, or brace-led path segments: fail closed.
    if (
      rawPath.includes('.')
      || /[*?[]/.test(rawPath)
      || /(?:^|[\s/"'=<>(`;|&:])\{/.test(rawPath)
    ) {
      return true;
    }
  }
  for (const variant of braceRes.values) {
    if (variant !== rawPath && SENSITIVE_PATH_PATTERNS.some((re) => re.test(variant))) return true;
    if (/[*?[]/.test(variant) || /[@+!*?]\(/.test(variant)) {
      const segs = variant.replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
      for (const seg of segs) {
        if (segmentMatchesSensitiveGlob(seg)) {
          return true;
        }
      }
      for (const run of SENSITIVE_GLOB_SEGMENT_PAIRS) {
        for (let at = 0; at + run.length <= segs.length; at += 1) {
          if (
            run.every((word, offset) =>
              extglobSegmentToConservativeGlobs(segs[at + offset]!).some((g) => posixGlobMatchesSensitiveSegment(g, word)),
            )
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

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
        const trimmedP = p.trim().replace(/^["']|["']$/g, '');
        if (trimmedP && !/^file:\/\//i.test(trimmedP) && !trimmedP.startsWith('~') && !trimmedP.startsWith('$HOME') && !trimmedP.startsWith('${HOME}')) {
          out.add(resolvePathFollowSymlinks(baseDir, trimmedP));
        }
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
  const addPath = (raw: string, cwd: string, assignedMap: ReadonlyMap<string, readonly string[]>): void => {
    const varExp = expandShellAssignedVars(raw, assignedMap, homeDir, cwd);
    const expandedInputs = [...new Set([raw, ...varExp.values])];
    for (const candidateInput of expandedInputs) {
      if (!candidateInput) continue;
      const braceRes = expandShellBraces(candidateInput, 64);
      if (braceRes.truncated) {
        out.add(candidateInput);
      }
      for (const variant of braceRes.values) {
        const norm = normalizeCandidatePath(variant, cwd, homeDir);
        if (!norm) continue;
        out.add(norm);
        try {
          out.add(resolvePathThroughSymlinks(norm));
          const trimmedV = variant.trim().replace(/^["']|["']$/g, '');
          if (trimmedV && !/^file:\/\//i.test(trimmedV) && !trimmedV.startsWith('~') && !trimmedV.startsWith('$HOME') && !trimmedV.startsWith('${HOME}')) {
            out.add(resolvePathFollowSymlinks(cwd, trimmedV));
          }
        } catch {
          // keep lexical normalized path
        }
      }
    }
  };
  for (const cmd of commands) {
    for (const startBase of baseDirs) {
      const walked = walkShellCommand(cmd, { cwd: startBase, readScripts: true });
      const assignedMap = buildShellAssignedVarMap(
        collectCombinedShellAssignments(walked.assignments, walked.programs),
        process.env,
      );
      if (cmd.includes('{') && cmd.includes('}')) {
        for (const rawTok of cmd.trim().split(/\s+/)) {
          if (rawTok.includes('{') && rawTok.includes('}')) {
            addPath(rawTok, startBase, assignedMap);
          }
        }
      }
      for (const prog of walked.programs) {
        const cwd = prog.cwd || startBase;
        for (const arg of prog.args) {
          if (!arg) continue;
          const argCands = arg.includes('$')
            ? [...new Set([arg, ...expandShellAssignedVars(arg, assignedMap, homeDir, cwd).values])]
            : [arg];
          for (const cand of argCands) {
            if (!cand) continue;
            const eq = cand.indexOf('=');
            if (eq > 0 && eq < cand.length - 1) {
              addPath(cand.slice(eq + 1), cwd, assignedMap);
            }
            if (!cand.startsWith('-')) {
              addPath(cand, cwd, assignedMap);
            } else if (!cand.startsWith('--') && cand.length > 2) {
              addPath(cand.slice(2), cwd, assignedMap);
            }
          }
        }
        for (const r of prog.redirects) {
          addPath(r.target.value, cwd, assignedMap);
        }
      }
    }
  }
  return [...out];
}

const OPAQUE_CWD_POLICY_IMPLICIT_PROGS: ReadonlySet<string> = new Set([
  'find', 'rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'fdfind', 'tree', 'du',
  'ls', 'dir', 'vdir', 'cat', 'head', 'tail', 'cp', 'mv', 'rm', 'tar', 'gtar', 'bsdtar',
  'git', 'sed', 'gsed', 'sort', 'sponge', 'awk', 'gawk', 'mawk', 'nawk', 'busybox-awk', 'stat', 'chmod', 'chown', 'chgrp',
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
      const op = stripRedirectFdPrefix(r.operator);
      const isFileRedir =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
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
  'tee', 'cp', 'mv', 'install', 'ln', 'touch', 'dd', 'sed', 'gsed', 'sort', 'sponge', 'curl', 'wget', 'rsync', 'patch', 'crontab',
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

const PATCH_LONG_VALUE_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--input', 4],
  ['--strip', 4],
  ['--fuzz', 4],
  ['--get', 3],
  ['--ifdef', 4],
  ['--prefix', 4],
  ['--suffix', 4],
  ['--version-control', 10],
  ['--basename-prefix', 5],
  ['--read-only', 5],
  ['--quoting-style', 4],
  ['--reject-format', 11],
];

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
        const assignedMap = buildShellAssignedVarMap(
          collectCombinedShellAssignments(walked.assignments, walked.programs),
          process.env,
        );
        const checkWriteTarget = (rawTarget: string, built: boolean, cwd: string): string | undefined => {
          const trimmed = rawTarget.trim();
          if (!trimmed) return undefined;
          const exp = expandShellAssignedVars(trimmed, assignedMap, homeDir, cwd);
          const candidates = [...new Set([trimmed, ...exp.values])];
          const hit = writesRunByItself(candidates, cwd, searchPath, homeDir);
          if (hit) return hit;
          if (
            built
            && (
              exp.truncated
              || exp.hasOpaqueAssignedVar
              || exp.hasUnresolvedVar
              || exp.hasUnsupportedExpansion
              || trimmed.includes('$(')
              || trimmed.includes('`')
            )
          ) {
            return `dynamic write target "${trimmed}"`;
          }
          return undefined;
        };
        const writeState = createSameCommandWriteState();
        for (const prog of walked.programs) {
          recordProgramWriteRedirects(prog, writeState, homeDir);
          const cwd = prog.cwd || startCwd;
          for (const r of prog.redirects) {
            const op = stripRedirectFdPrefix(r.operator);
            const isFileWrite =
              op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
              || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
            if (isFileWrite) {
              const hit = checkWriteTarget(r.target.value, r.target.built, cwd);
              if (hit) return hit;
            }
          }
          if (!RUN_BY_ITSELF_WRITER_PROGS.has(prog.program)) {
            recordProgramWritesForScriptCheck(prog, writeState, homeDir);
            continue;
          }
          const p = prog.program;
          const writeTargets: Array<{ readonly value: string; readonly built: boolean }> = [];
          const pushTarget = (value: string, built = false): void => {
            writeTargets.push({ value, built });
          };
          if (p === 'dd') {
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              const ddExp = built ? expandShellAssignedVars(a, assignedMap, homeDir, cwd) : undefined;
              const ddCands = ddExp ? [...new Set([a, ...ddExp.values])] : [a];
              let matchedOf = false;
              for (const cand of ddCands) {
                if (cand.startsWith('of=')) {
                  matchedOf = true;
                  pushTarget(cand.slice(3), built);
                }
              }
              if (
                !matchedOf
                && built
                && (
                  (ddExp && (ddExp.truncated || ddExp.hasOpaqueAssignedVar || ddExp.hasUnresolvedVar || ddExp.hasUnsupportedExpansion))
                  || a.includes('$(')
                  || a.includes('`')
                )
              ) {
                pushTarget(a, true);
              }
            }
          } else if (p === 'sed' || p === 'gsed') {
            const SED_BOOL_LONG_FLAGS = new Set([
              '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
              '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
              '--binary', '--help', '--version',
            ]);
            const SED_BOOL_SHORT_CHARS = new Set(['n', 'E', 'r', 's', 'u', 'z', 'b', 'c', 'h', 'V']);
            let isInPlace = false;
            let sawBareShortInPlace = false;
            let sawScriptOpt = false;
            const sedScripts: Array<{ readonly text: string; readonly built: boolean }> = [];
            const sedScriptFiles: Array<{ readonly path: string; readonly built: boolean }> = [];
            const positionalArgs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            let prevSedFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevSedFlagCouldTakeValue) {
                  prevSedFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                continue;
              }
              prevSedFlagCouldTakeValue = false;
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                positionalArgs.push({ value: a, built });
                continue;
              }
              if (a.startsWith('--')) {
                if (matchesLongOpt(a, '--in-place', 3)) {
                  isInPlace = true;
                  continue;
                }
                const exprOpt = matchLongOpt(a, '--expression', 3);
                if (exprOpt) {
                  sawScriptOpt = true;
                  if (exprOpt.hasEq) {
                    sedScripts.push({ text: exprOpt.eqValue ?? '', built });
                  } else if (prog.args[i + 1] !== undefined) {
                    const nextIdx = ++i;
                    sedScripts.push({ text: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                  }
                  continue;
                }
                const fileOpt = matchLongOpt(a, '--file', 4);
                if (fileOpt) {
                  sawScriptOpt = true;
                  if (fileOpt.hasEq) {
                    sedScriptFiles.push({ path: fileOpt.eqValue ?? '', built });
                  } else if (prog.args[i + 1] !== undefined) {
                    const nextIdx = ++i;
                    sedScriptFiles.push({ path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                  } else {
                    return 'sed --file (missing script path)';
                  }
                  continue;
                }
                const lineLenOpt = matchLongOpt(a, '--line-length', 4);
                if (lineLenOpt) {
                  if (!lineLenOpt.hasEq && prog.args[i + 1] !== undefined) i += 1;
                  continue;
                }
                if (!a.includes('=') && !SED_BOOL_LONG_FLAGS.has(a)) {
                  prevSedFlagCouldTakeValue = true;
                }
                continue;
              }
              if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'e') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScripts.push({ text: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      sedScripts.push({ text: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'f') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScriptFiles.push({ path: attached, built });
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
                    if (j === a.length - 1) {
                      // Standalone `-i` (or cluster ending in `i`): on macOS/BSD `sed`, the next token
                      // is the backup extension (e.g. `sed -i '' 'w .envrc' foo.txt`), NOT the script!
                      sawBareShortInPlace = true;
                    }
                    break;
                  }
                  if (ch === 'l') {
                    if (j === a.length - 1 && prog.args[i + 1] !== undefined) i += 1;
                    break;
                  }
                  if (!SED_BOOL_SHORT_CHARS.has(ch)) {
                    prevSedFlagCouldTakeValue = true;
                    break;
                  }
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
              if (wasPathWrittenInCommand(resolvedScript, writeState)) {
                return `sed script file "${scriptFile.path}" (modified in same command)`;
              }
              const readRes = readTextFileBounded(resolvedScript, 256 * 1024);
              if (!readRes.ok) {
                return `sed script file "${scriptFile.path}"`;
              }
              sedScripts.push({ text: readRes.content, built: false });
            }
            if (!sawScriptOpt && positionalArgs.length > 0) {
              sedScripts.push({ text: positionalArgs[0]!.value, built: positionalArgs[0]!.built });
              if (sawBareShortInPlace) {
                const bsdMode = classifyBsdInPlaceSecondPositional(positionalArgs.map((p) => p.value));
                if (bsdMode !== 'filename') {
                  // On macOS/BSD `sed -i '' 'w .envrc' foo.txt`, positionalArgs[0] is the backup suffix
                  // and positionalArgs[1] is the actual sed script: inspect BOTH so neither GNU nor BSD sed slips past.
                  sedScripts.push({ text: positionalArgs[1]!.value, built: positionalArgs[1]!.built });
                }
              }
            }
            if (isInPlace) {
              const fileTargets = sawScriptOpt ? positionalArgs : positionalArgs.slice(1);
              for (const pos of fileTargets) pushTarget(pos.value, pos.built);
            }
            for (const scriptEntry of sedScripts) {
              const sedExp = scriptEntry.built
                ? expandShellAssignedVars(scriptEntry.text, assignedMap, homeDir, cwd)
                : undefined;
              if (
                scriptEntry.built
                && (
                  (sedExp && (sedExp.truncated || sedExp.hasOpaqueAssignedVar || sedExp.hasUnresolvedVar || sedExp.hasUnsupportedExpansion))
                  || scriptEntry.text.includes('$(')
                  || scriptEntry.text.includes('`')
                )
              ) {
                return `dynamic ${p} script "${scriptEntry.text}"`;
              }
              const scriptForms = sedExp
                ? [...new Set([scriptEntry.text, ...sedExp.values])]
                : [scriptEntry.text];
              for (const script of scriptForms) {
                const sedAnalysis = analyzeSedScript(script);
                if (sedAnalysis.hasExec) {
                  return `${p} shell execution (e / s///e)`;
                }
                for (const target of sedAnalysis.writeFiles) {
                  pushTarget(target, scriptEntry.built);
                }
                for (const target of extractSedWriteTargets(script)) {
                  pushTarget(target, scriptEntry.built);
                }
              }
            }
          } else if (p === 'sort') {
            const SORT_VAL_SHORTS = new Set(['k', 't', 'S', 'T']);
            const SORT_BOOL_SHORTS = new Set(['b', 'c', 'C', 'd', 'f', 'g', 'h', 'i', 'm', 'M', 'n', 'r', 'R', 's', 'u', 'V', 'z']);
            const SORT_VAL_LONGS = new Set([
              '--key', '--field-separator', '--buffer-size', '--temporary-directory',
              '--compress-program', '--random-source', '--batch-size', '--files0-from',
              '--sort', '--parallel',
            ]);
            const SORT_BOOL_LONGS = new Set([
              '--ignore-leading-blanks', '--dictionary-order', '--ignore-case',
              '--general-numeric-sort', '--ignore-nonprinting', '--month-sort',
              '--human-numeric-sort', '--numeric-sort', '--random-sort', '--reverse',
              '--version-sort', '--check', '--merge', '--stable', '--unique',
              '--zero-terminated', '--debug', '--help', '--version',
            ]);
            let afterDoubleDash = false;
            let prevSortFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevSortFlagCouldTakeValue) {
                  prevSortFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                break;
              }
              prevSortFlagCouldTakeValue = false;
              const sortOutOpt = matchLongOpt(a, '--output', 3);
              if (a === '-o' || (sortOutOpt !== null && !sortOutOpt.hasEq)) {
                if (prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
                }
              } else if (sortOutOpt !== null && sortOutOpt.hasEq) {
                const target = sortOutOpt.eqValue ?? '';
                if (target) pushTarget(target, built);
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (SORT_VAL_LONGS.has(a)) {
                    if (i + 1 < prog.args.length) i += 1;
                  } else if (!SORT_BOOL_LONGS.has(a)) {
                    prevSortFlagCouldTakeValue = true;
                  }
                }
              } else if (a.startsWith('-') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      pushTarget(attached, built);
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
                    }
                    break;
                  }
                  if (SORT_VAL_SHORTS.has(ch)) {
                    if (j === a.length - 1 && i + 1 < prog.args.length) i += 1;
                    break;
                  }
                  if (!SORT_BOOL_SHORTS.has(ch)) {
                    prevSortFlagCouldTakeValue = true;
                    break;
                  }
                }
              }
            }
          } else if (p === 'sponge') {
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
              if (!afterDoubleDash && a.startsWith('-') && a.length > 1) continue;
              pushTarget(a, built);
            }
          } else if (p === 'git') {
            const GIT_ARCHIVE_VAL_LONGS = new Set(['--format', '--prefix', '--remote', '--exec', '--add-file', '--add-virtual-file']);
            const GIT_ARCHIVE_BOOL_FLAGS = new Set(['-l', '--list', '-v', '--verbose', '--worktree-attributes', '--help']);
            let gitSub: string | undefined;
            let gitSubAction: string | undefined;
            let gitSubIdx = -1;
            let afterDoubleDash = false;
            let prevGitFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevGitFlagCouldTakeValue) {
                  prevGitFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                break;
              }
              prevGitFlagCouldTakeValue = false;
              if (gitSub === undefined) {
                if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--config-env' || a === '--attr-source') {
                  if (prog.args[i + 1] !== undefined) i += 1;
                  continue;
                }
                if (a.startsWith('-')) continue;
                gitSub = a;
                gitSubIdx = i;
                continue;
              }
              if (gitSub === 'maintenance' && gitSubAction === undefined && !a.startsWith('-')) {
                gitSubAction = a;
              }
              const gitOutOpt = matchLongOpt(a, '--output', 5);
              if (gitOutOpt !== null && !gitOutOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
              } else if (gitOutOpt !== null && gitOutOpt.hasEq) {
                const target = gitOutOpt.eqValue ?? '';
                if (target) pushTarget(target, built);
              } else if (gitSub === 'archive' && a === '-o' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
              } else if (gitSub === 'archive' && !a.startsWith('--') && a.startsWith('-o') && a.length > 2) {
                pushTarget(a.slice(2), built);
              } else if (a.startsWith('-') && a !== '-' && !a.includes('=')) {
                if (gitSub === 'archive' && GIT_ARCHIVE_VAL_LONGS.has(a)) {
                  if (prog.args[i + 1] !== undefined) i += 1;
                } else if (!GIT_ARCHIVE_BOOL_FLAGS.has(a)) {
                  prevGitFlagCouldTakeValue = true;
                }
              }
            }
            if (gitSub === 'maintenance' && (gitSubAction === 'start' || gitSubAction === 'register' || gitSubAction === undefined)) {
              return 'git maintenance scheduler (cron/systemd/LaunchAgent)';
            }
            if (gitSub === 'config') {
              const configArgs = prog.args.slice(gitSubIdx + 1);
              const READONLY_CONFIG_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
                ['--list', 4],
                ['--get', 4],
                ['--get-all', 4],
                ['--get-regexp', 4],
                ['--get-urlmatch', 4],
                ['--get-color', 4],
                ['--get-colorbool', 4],
                ['--help', 3],
              ];
              const MUTATING_CONFIG_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
                ['--add', 4],
                ['--replace-all', 5],
                ['--unset', 4],
                ['--unset-all', 8],
                ['--rename-section', 5],
                ['--remove-section', 5],
                ['--edit', 3],
              ];
              const VALUE_CONFIG_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
                ['--file', 4],
                ['--blob', 4],
                ['--type', 3],
                ['--default', 3],
                ['--comment', 3],
                ['--value', 3],
                ['--url', 4],
                ['--get-color', 10],
                ['--get-colorbool', 10],
                ['--get-urlmatch', 10],
              ];
              const BOOL_CONFIG_LONG_FLAGS = new Set([
                '--global', '--system', '--local', '--worktree', '--list', '--get', '--get-all',
                '--get-regexp', '--null', '--includes', '--no-includes', '--show-origin',
                '--show-scope', '--name-only', '--fixed-value', '--bool', '--int',
                '--bool-or-int', '--path', '--expiry-date', '--help',
              ]);
              let hasReadOnlyFlag = false;
              let hasMutatingFlag = false;
              let cfgAfterDash = false;
              let prevCfgFlagCouldTakeValue = false;
              const cfgPositionals: string[] = [];
              const configFileTargets: Array<{ readonly value: string; readonly built: boolean }> = [];
              for (let ci = 0; ci < configArgs.length; ci += 1) {
                const rawCa = configArgs[ci]!;
                const caWord = prog.words[gitSubIdx + 2 + ci];
                const caBuilt = Boolean(caWord?.built);
                let ca = rawCa;
                if (caBuilt) {
                  const exp = expandShellAssignedVars(rawCa, assignedMap, homeDir, cwd);
                  if (
                    exp.truncated
                    || exp.hasOpaqueAssignedVar
                    || exp.hasUnresolvedVar
                    || exp.hasUnsupportedExpansion
                    || Boolean(caWord?.truncated)
                    || (caWord?.substitutions.length ?? 0) > 0
                    || exp.values.length !== 1
                    || exp.values.some((v) => /[\s$`]/.test(v))
                  ) {
                    hasMutatingFlag = true;
                    continue;
                  }
                  ca = exp.values[0]!;
                }
                if (!cfgAfterDash && ca === '--') {
                  if (prevCfgFlagCouldTakeValue) {
                    prevCfgFlagCouldTakeValue = false;
                    continue;
                  }
                  cfgAfterDash = true;
                  continue;
                }
                prevCfgFlagCouldTakeValue = false;
                if (!cfgAfterDash && ca.startsWith('-') && ca.length > 1) {
                  if (ca.startsWith('--')) {
                    if (MUTATING_CONFIG_LONG_SPECS.some(([full, min]) => matchesBoolLongOpt(ca, full, min))) {
                      hasMutatingFlag = true;
                      continue;
                    }
                    if (READONLY_CONFIG_LONG_SPECS.some(([full, min]) => matchesBoolLongOpt(ca, full, min))) {
                      hasReadOnlyFlag = true;
                      const matchedRoVal = VALUE_CONFIG_LONG_SPECS.map(([full, min]) => matchLongOpt(ca, full, min)).find((m) => m !== null);
                      if (matchedRoVal && !matchedRoVal.hasEq && ci + 1 < configArgs.length) {
                        ci += 1;
                      }
                      continue;
                    }
                    const fileOpt = matchLongOpt(ca, '--file', 4);
                    if (fileOpt) {
                      if (fileOpt.hasEq) {
                        if (fileOpt.eqValue) configFileTargets.push({ value: fileOpt.eqValue, built: caBuilt });
                      } else if (ci + 1 < configArgs.length) {
                        const nextIdx = ++ci;
                        configFileTargets.push({ value: configArgs[nextIdx]!, built: Boolean(prog.words[gitSubIdx + 2 + nextIdx]?.built) });
                      }
                      continue;
                    }
                    const matchedVal = VALUE_CONFIG_LONG_SPECS.map(([full, min]) => matchLongOpt(ca, full, min)).find((m) => m !== null);
                    if (matchedVal) {
                      if (!matchedVal.hasEq && ci + 1 < configArgs.length) {
                        ci += 1;
                      }
                      continue;
                    }
                    if (!ca.includes('=') && !BOOL_CONFIG_LONG_FLAGS.has(ca)) {
                      prevCfgFlagCouldTakeValue = true;
                    }
                    continue;
                  }
                  // Short option cluster: parse char-by-char and stop immediately on `-f` or `-b`
                  // so filename characters (e.g. `-f.zlogin`, `-f.bash_login`, `-fl.pth`) are NEVER
                  // misread as read-only `-l` or mutating `-e`.
                  for (let j = 1; j < ca.length; j += 1) {
                    const ch = ca[j]!;
                    if (ch === 'f') {
                      const attached = ca.slice(j + 1);
                      if (attached.length > 0) {
                        configFileTargets.push({ value: attached, built: caBuilt });
                      } else if (ci + 1 < configArgs.length) {
                        const nextIdx = ++ci;
                        configFileTargets.push({ value: configArgs[nextIdx]!, built: Boolean(prog.words[gitSubIdx + 2 + nextIdx]?.built) });
                      }
                      break;
                    }
                    if (ch === 'b') {
                      if (j === ca.length - 1 && ci + 1 < configArgs.length) {
                        prevCfgFlagCouldTakeValue = true;
                      }
                      break;
                    }
                    if (ch === 'e') {
                      hasMutatingFlag = true;
                      continue;
                    }
                    if (ch === 'l') {
                      hasReadOnlyFlag = true;
                      continue;
                    }
                    if (ch === 'z' || ch === 'h') {
                      continue;
                    }
                    prevCfgFlagCouldTakeValue = true;
                    break;
                  }
                  continue;
                }
                cfgPositionals.push(ca);
              }
              const firstPos = cfgPositionals[0];
              const isMutatingSub =
                firstPos === 'set'
                || firstPos === 'unset'
                || firstPos === 'rename-section'
                || firstPos === 'remove-section'
                || firstPos === 'edit';
              const isReadOnlySub = firstPos === 'list' || firstPos === 'get';
              const isReadOnlyConfig =
                !hasMutatingFlag
                && !isMutatingSub
                && (hasReadOnlyFlag || isReadOnlySub || cfgPositionals.length <= 1);
              if (!isReadOnlyConfig) {
                for (const ft of configFileTargets) pushTarget(ft.value, ft.built);
                return configFileTargets.length > 0
                  ? `git config (${configFileTargets[0]!.value})`
                  : 'git config (.git/config or ~/.gitconfig)';
              }
            }
          } else if (p === 'curl') {
            let remoteName = false;
            let anyRemoteName = false;
            let outputDir: { readonly value: string; readonly built: boolean } | undefined;
            const outputDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let explicitOutputs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let urls: string[] = [];
            const allExplicitOutputs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const allUrls: string[] = [];
            let afterDoubleDash = false;
            const pushCurlTargets = (
              blockOutputs: ReadonlyArray<{ readonly value: string; readonly built: boolean }>,
              blockUrls: readonly string[],
              blockRemoteName: boolean,
              blockDir: { readonly value: string; readonly built: boolean } | undefined,
            ): void => {
              for (const target of blockOutputs) {
                pushTarget(target.value, target.built);
                if (
                  blockDir !== undefined
                  && !isAbsolute(target.value)
                  && !target.value.startsWith('~')
                  && !target.value.startsWith('$HOME')
                  && !target.value.startsWith('${HOME}')
                ) {
                  pushTarget(join(blockDir.value, target.value), blockDir.built || target.built);
                }
              }
              if (blockRemoteName) {
                const targetDir = blockDir?.value ?? cwd;
                const dirBuilt = blockDir?.built ?? false;
                pushTarget(targetDir, dirBuilt);
                for (const u of blockUrls) {
                  const base = extractUrlBasename(u);
                  if (base) pushTarget(join(targetDir, base), dirBuilt);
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
              const built = Boolean(prog.words[i + 1]?.built);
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
              if (a === '--output' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target !== '-') explicitOutputs.push({ value: target, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (a.startsWith('--output=')) {
                const target = a.slice('--output='.length);
                if (target !== '-') explicitOutputs.push({ value: target, built });
              } else if (a === '--output-dir' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                outputDir = { value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) };
                outputDirs.push(outputDir);
                pushTarget(outputDir.value, outputDir.built);
              } else if (a.startsWith('--output-dir=')) {
                outputDir = { value: a.slice('--output-dir='.length), built };
                outputDirs.push(outputDir);
                pushTarget(outputDir.value, outputDir.built);
              } else if (a === '--url' && prog.args[i + 1] !== undefined) {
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
                      if (attached !== '-') explicitOutputs.push({ value: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      const next = prog.args[nextIdx]!;
                      if (next !== '-') explicitOutputs.push({ value: next, built: Boolean(prog.words[nextIdx + 1]?.built) });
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
            const outputDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const urls: string[] = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                urls.push(a);
                continue;
              }
              const wgetOutOpt = matchLongOpt(a, '--output-document', 10);
              const wgetDirOpt = matchLongOpt(a, '--directory-prefix', 5);
              if (matchesBoolLongOpt(a, '--spider', 4)) {
                isSpider = true;
              } else if (matchesBoolLongOpt(a, '--no-spider', 7)) {
                isSpider = false;
              } else if (wgetOutOpt !== null && !wgetOutOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target === '-') {
                  outputToStdout = true;
                } else {
                  hasExplicitOutput = true;
                  pushTarget(target, Boolean(prog.words[nextIdx + 1]?.built));
                }
              } else if (wgetOutOpt !== null && wgetOutOpt.hasEq) {
                const target = wgetOutOpt.eqValue ?? '';
                if (target === '-') {
                  outputToStdout = true;
                } else if (target) {
                  hasExplicitOutput = true;
                  pushTarget(target, built);
                }
              } else if (wgetDirOpt !== null && !wgetDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                outputDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (wgetDirOpt !== null && wgetDirOpt.hasEq) {
                outputDirs.push({ value: wgetDirOpt.eqValue ?? '', built });
              } else if (WGET_LONG_VALUE_FLAGS.has(a) && prog.args[i + 1]) {
                i += 1;
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'O') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target === '-') {
                      outputToStdout = true;
                    } else if (target) {
                      hasExplicitOutput = true;
                      pushTarget(target, targetBuilt);
                    }
                    break;
                  }
                  if (ch === 'P') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) outputDirs.push({ value: target, built: targetBuilt });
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
                  pushTarget(dir.value, dir.built);
                  for (const u of urls) {
                    const base = extractUrlBasename(u);
                    if (base) pushTarget(join(dir.value, base), dir.built);
                  }
                }
              } else if (!hasExplicitOutput && urls.length > 0) {
                pushTarget(cwd, false);
                for (const u of urls) {
                  const base = extractUrlBasename(u);
                  if (base) pushTarget(join(cwd, base), false);
                }
              }
            }
          } else if (p === 'patch') {
            const patchDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const positionalFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
            const outputFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
            let isDryRun = false;
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionalFiles.push({ value: a, built });
                pushTarget(a, built);
                continue;
              }
              if (matchesBoolLongOpt(a, '--dry-run', 4)) {
                isDryRun = true;
                continue;
              }
              const patchOutOpt = matchLongOpt(a, '--output', 3);
              const patchRejOpt = matchLongOpt(a, '--reject-file', 11);
              const patchDirOpt = matchLongOpt(a, '--directory', 4);
              const patchOutOrRej = patchOutOpt ?? patchRejOpt;
              if (patchOutOrRej !== null && !patchOutOrRej.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target !== '-') outputFiles.push({ value: target, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (patchOutOrRej !== null && patchOutOrRej.hasEq) {
                const target = patchOutOrRej.eqValue ?? '';
                if (target && target !== '-') outputFiles.push({ value: target, built });
              } else if (patchDirOpt !== null && !patchDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const dir = prog.args[nextIdx]!;
                const dirBuilt = Boolean(prog.words[nextIdx + 1]?.built);
                patchDirs.push({ value: dir, built: dirBuilt });
                pushTarget(dir, dirBuilt);
              } else if (patchDirOpt !== null && patchDirOpt.hasEq) {
                const dir = patchDirOpt.eqValue ?? '';
                if (dir) {
                  patchDirs.push({ value: dir, built });
                  pushTarget(dir, built);
                }
              } else if (PATCH_LONG_VALUE_SPECS.some(([full, min]) => matchesBoolLongOpt(a, full, min)) && prog.args[i + 1] !== undefined) {
                i += 1;
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o' || ch === 'r') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target && target !== '-') outputFiles.push({ value: target, built: targetBuilt });
                    break;
                  }
                  if (ch === 'd') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) {
                      patchDirs.push({ value: target, built: targetBuilt });
                      pushTarget(target, targetBuilt);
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
              pushTarget(file.value, file.built);
            }
            for (const dir of patchDirs) {
              for (const file of [...positionalFiles, ...outputFiles]) {
                if (!isAbsolute(file.value) && !file.value.startsWith('~') && !file.value.startsWith('$HOME') && !file.value.startsWith('${HOME}')) {
                  pushTarget(join(dir.value, file.value), dir.built || file.built);
                }
              }
            }
            if (!isDryRun && patchDirs.length === 0 && outputFiles.length === 0 && positionalFiles.length === 0) {
              pushTarget(cwd, false);
            }
          } else if (p === 'tar' || p === 'gtar' || p === 'bsdtar') {
            const TAR_SHORT_VALUE_CHARS = new Set(['f', 'T', 'X', 'b', 'V', 'L', 'F', 'K', 'N', 'H', 'g', 'I']);
            const TAR_BOOL_LONG_FLAGS = new Set([
              '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
              '--auto-compress', '--no-auto-compress', '--compress', '--uncompress', '--verbose',
              '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
              '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files',
              '--overwrite', '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference',
              '--hard-dereference', '--one-file-system', '--sparse', '--to-stdout', '--force-local',
              '--help', '--version',
            ]);
            const TAR_VAL_LONG_FLAGS = new Set([
              '--exclude', '--exclude-from', '--files-from', '--strip-components', '--strip',
              '--transform', '--xform', '--format', '--blocking-factor', '--record-size',
              '--tape-length', '--label', '--newer', '--after-date', '--newer-mtime', '--mtime',
              '--owner', '--group', '--mode', '--sort', '--quoting-style', '--add-file',
              '--starting-file', '--listed-incremental', '--level', '--suffix', '--warning',
            ]);
            let isList = false;
            let isCreate = false;
            let isExtract = false;
            const extractDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const archiveFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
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
                    extractDirs.push({ value: dir, built: Boolean(prog.words[cursor + 1]?.built) });
                    cursor += 1;
                  }
                } else if (ch === 'f') {
                  const archive = prog.args[cursor];
                  if (archive) {
                    if (archive !== '-') archiveFiles.push({ value: archive, built: Boolean(prog.words[cursor + 1]?.built) });
                    cursor += 1;
                  }
                } else if (TAR_SHORT_VALUE_CHARS.has(ch)) {
                  if (cursor < prog.args.length) cursor += 1;
                }
              }
              startIdx = cursor;
            }
            let afterDoubleDash = false;
            let prevTarFlagCouldTakeValue = false;
            for (let i = startIdx; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevTarFlagCouldTakeValue) {
                  prevTarFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                continue;
              }
              prevTarFlagCouldTakeValue = false;
              if (afterDoubleDash || !a.startsWith('-') || a === '-') continue;
              const tarDirOpt = matchLongOpt(a, '--directory', 5);
              const tarFileOpt = matchLongOpt(a, '--file', 4);
              if (matchesBoolLongOpt(a, '--list', 4)) {
                isList = true;
              } else if (matchesBoolLongOpt(a, '--create', 4) || matchesBoolLongOpt(a, '--append', 4) || matchesBoolLongOpt(a, '--update', 4)) {
                isCreate = true;
              } else if (matchesBoolLongOpt(a, '--extract', 4) || matchesBoolLongOpt(a, '--get', 4)) {
                isExtract = true;
              } else if (tarDirOpt !== null && !tarDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (tarDirOpt !== null && tarDirOpt.hasEq) {
                extractDirs.push({ value: tarDirOpt.eqValue ?? '', built });
              } else if (tarFileOpt !== null && !tarFileOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const archive = prog.args[nextIdx]!;
                if (archive !== '-') archiveFiles.push({ value: archive, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (tarFileOpt !== null && tarFileOpt.hasEq) {
                const archive = tarFileOpt.eqValue ?? '';
                if (archive && archive !== '-') archiveFiles.push({ value: archive, built });
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (TAR_VAL_LONG_FLAGS.has(a)) {
                    if (prog.args[i + 1] !== undefined) i += 1;
                  } else if (!TAR_BOOL_LONG_FLAGS.has(a)) {
                    prevTarFlagCouldTakeValue = true;
                  }
                }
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
                      extractDirs.push({ value: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'f') {
                    const attached = a.slice(j + 1);
                    const archBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const archive = attached.length > 0 ? attached : prog.args[++i];
                    if (archive && archive !== '-') {
                      archiveFiles.push({ value: archive, built: archBuilt });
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
                for (const d of extractDirs) pushTarget(d.value, d.built);
              } else {
                pushTarget(cwd, false);
              }
            }
            if (isCreate && archiveFiles.length > 0) {
              for (const af of archiveFiles) pushTarget(af.value, af.built);
            }
          } else if (p === 'unzip') {
            let isReadOnlyUnzip = false;
            const extractDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') continue;
              if (a === '-d' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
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
                      extractDirs.push({ value: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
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
                for (const d of extractDirs) pushTarget(d.value, d.built);
              } else {
                pushTarget(cwd, false);
              }
            }
          } else if (p === 'crontab') {
            let sawListFlag = false;
            let sawMutatingOrUnknown = false;
            let afterDoubleDash = false;
            for (let ci = 0; ci < prog.args.length; ci += 1) {
              const a = prog.args[ci]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                // Any positional file operand (e.g. `crontab -- -l` or `crontab file`) installs a crontab!
                sawMutatingOrUnknown = true;
                break;
              }
              if (a === '-u') {
                if (ci + 1 >= prog.args.length) { sawMutatingOrUnknown = true; break; }
                ci += 1;
                continue;
              }
              if (a === '-l') {
                sawListFlag = true;
                continue;
              }
              if (!a.startsWith('--') && /^-[a-zA-Z]+$/.test(a)) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'l') {
                    sawListFlag = true;
                  } else if (ch === 'u') {
                    if (j === a.length - 1) {
                      if (ci + 1 >= prog.args.length) sawMutatingOrUnknown = true;
                      else ci += 1;
                    }
                    break;
                  } else {
                    sawMutatingOrUnknown = true;
                    break;
                  }
                }
                if (sawMutatingOrUnknown) break;
                continue;
              }
              sawMutatingOrUnknown = true;
              break;
            }
            if (!sawListFlag || sawMutatingOrUnknown) return 'crontab';
          } else {
            const shortValueFlags = p === 'install' ? INSTALL_SHORT_VALUE_FLAGS : CP_MV_LN_SHORT_VALUE_FLAGS;
            const supportsTargetDirFlag = p === 'cp' || p === 'mv' || p === 'install' || p === 'ln';
            let hasParents = false;
            const explicitTargetDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const positionals: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionals.push({ value: a, built });
                pushTarget(a, built);
                continue;
              }
              if (p === 'cp' && matchesBoolLongOpt(a, '--parents', 4)) {
                hasParents = true;
                continue;
              }
              const targetDirOpt = supportsTargetDirFlag ? matchLongOpt(a, '--target-directory', 3) : null;
              const eq = a.indexOf('=');
              if (targetDirOpt !== null && targetDirOpt.hasEq) {
                const dir = targetDirOpt.eqValue ?? '';
                if (dir) {
                  explicitTargetDirs.push({ value: dir, built });
                  pushTarget(dir, built);
                }
              } else if (targetDirOpt !== null && !targetDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const dir = prog.args[nextIdx]!;
                const dirBuilt = Boolean(prog.words[nextIdx + 1]?.built);
                explicitTargetDirs.push({ value: dir, built: dirBuilt });
                pushTarget(dir, dirBuilt);
              } else if (supportsTargetDirFlag && !a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 't') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      explicitTargetDirs.push({ value: attached, built });
                      pushTarget(attached, built);
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      const dir = prog.args[nextIdx]!;
                      const dirBuilt = Boolean(prog.words[nextIdx + 1]?.built);
                      explicitTargetDirs.push({ value: dir, built: dirBuilt });
                      pushTarget(dir, dirBuilt);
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
                pushTarget(a.slice(eq + 1), built);
              }
            }
            const targetDirs: Array<{ readonly value: string; readonly built: boolean }> = explicitTargetDirs.length > 0
              ? explicitTargetDirs
              : positionals.length >= 2
                ? [positionals.at(-1)!]
                : (p === 'ln' && positionals.length === 1 ? [{ value: cwd, built: false }] : []);
            const sources = explicitTargetDirs.length > 0 || (p === 'ln' && positionals.length === 1)
              ? positionals
              : positionals.slice(0, -1);
            if (targetDirs.length > 0 && (p === 'cp' || p === 'mv' || p === 'ln' || p === 'install' || p === 'rsync')) {
              for (const targetDirEntry of targetDirs) {
                const expandedDirs = targetDirEntry.built
                  ? [...new Set([targetDirEntry.value, ...expandShellAssignedVars(targetDirEntry.value, assignedMap, homeDir, cwd).values])]
                  : [targetDirEntry.value];
                for (const targetDir of expandedDirs) {
                  if (!targetDir) continue;
                  for (const srcEntry of sources) {
                    const expandedSrcs = srcEntry.built
                      ? [...new Set([srcEntry.value, ...expandShellAssignedVars(srcEntry.value, assignedMap, homeDir, cwd).values])]
                      : [srcEntry.value];
                    for (const src of expandedSrcs) {
                      if (!src) continue;
                      if (
                        p === 'cp'
                        && hasParents
                        && !src.startsWith('~')
                        && !src.startsWith('$HOME')
                        && !src.startsWith('${HOME}')
                      ) {
                        pushTarget(join(targetDir, isAbsolute(src) ? src.replace(/^\/+/, '') : src), targetDirEntry.built || srcEntry.built);
                      }
                      if (p === 'rsync' && src.endsWith('/')) continue;
                      const trimmedSrc = src.replace(/\/+$/, '');
                      if (!trimmedSrc) continue;
                      const srcBase = basename(trimmedSrc);
                      if (srcBase && srcBase !== '.' && srcBase !== '..') {
                        pushTarget(join(targetDir, srcBase), targetDirEntry.built || srcEntry.built);
                      }
                    }
                  }
                }
              }
            }
          }
          for (const wt of writeTargets) {
            const hit = checkWriteTarget(wt.value, wt.built, cwd);
            if (hit) return hit;
          }
          recordProgramWritesForScriptCheck(prog, writeState, homeDir);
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
    if (hasUnsafeReadOnlyFlags(candidate)) return false;
    if (pathMatchesSensitivePattern(candidate)) return false;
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

export interface PolicyPackRule {
  readonly id?: string | undefined;
  readonly scope?: ApprovalScope | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny' | 'ask';
  readonly reason?: string | undefined;
}

export type PermissionRule = PolicyPackRule;

interface CompiledPolicyPackRule {
  readonly id: string;
  readonly packId: string;
  readonly scope: ApprovalScope;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly toolName: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly action: 'allow' | 'deny' | 'ask';
  readonly reason?: string | undefined;
}

interface CompiledNeverRunPattern {
  readonly id: string;
  readonly pattern: string;
  readonly re: RegExp;
  readonly label: string;
}

export interface PolicyRuleStore {
  load(): RememberedRule[];
  save(rule: RememberedRule): void;
  revoke?(id: string): boolean;
}

const SEMANTIC_CACHE_MAX = 256;
const SEMANTIC_CACHE_TTL_MS = 5 * 60_000;
const MAX_OWNER_APPROVALS_PER_SESSION = 64;

export interface PolicyCalibrationUpdate {
  readonly record?: GateCalibrationRecord | null | undefined;
  readonly records?: readonly GateCalibrationRecord[] | undefined;
  readonly endpoint?: string | undefined;
  readonly reloadFromDisk?: boolean | undefined;
}

const SED_EXEC_CHECK_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
  '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
  '--binary', '--help', '--version',
]);
const SED_EXEC_CHECK_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'n', 'E', 'r', 's', 'u', 'z', 'b', 'c', 'h', 'V',
]);

/**
 * Shared GNU/BSD `sed`/`gsed` shell-execution inspector used by BOTH `checkNeverRun` and
 * `matchRulesFromList` (`getDenyCommandViews`). Handles `-e`/`--expression`, `-f`/`--file`,
 * `-l`/`--line-length`, GNU/BSD `-i`/`--in-place`, and fails closed on unknown options,
 * dynamic expressions/paths, same-command script overwrites, and `e`/`s///e` payloads.
 */
function inspectSedProgramsForShellExec(
  walkedByCwd: readonly { readonly cwd: string; readonly programs: readonly WalkedProgram[] }[],
  homeDir: string,
  workspaceRoot?: string,
): string | undefined {
  for (const { cwd: walkCwd, programs } of walkedByCwd) {
    const sedWriteState = createSameCommandWriteState();
    for (const prog of programs) {
      recordProgramWriteRedirects(prog, sedWriteState, homeDir);
      if (prog.program !== 'sed' && prog.program !== 'gsed') {
        recordProgramWritesForScriptCheck(prog, sedWriteState, homeDir);
        continue;
      }
      let sawScriptOpt = false;
      let sawBareShortInPlace = false;
      let afterDash = false;
      const scriptFragments: Array<
        | { readonly kind: 'inline'; readonly content: string }
        | { readonly kind: 'file'; readonly path: string; readonly built: boolean }
      > = [];
      const positionals: string[] = [];
      for (let i = 0; i < prog.args.length; i += 1) {
        const a = prog.args[i]!;
        const built = Boolean(prog.words[i + 1]?.built);
        if (!afterDash && a === '--') {
          afterDash = true;
          continue;
        }
        if (afterDash || !a.startsWith('-') || a === '-') {
          if (!afterDash && built) {
            return `${prog.program} uses dynamic argument "${a}" before "--"`;
          }
          positionals.push(a);
          continue;
        }
        if (built) {
          return `${prog.program} uses dynamic option "${a}"`;
        }
        if (a.startsWith('--')) {
          const exprOpt = matchLongOpt(a, '--expression', 3);
          const fileOpt = matchLongOpt(a, '--file', 4);
          const lineLenOpt = matchLongOpt(a, '--line-length', 4);
          if (exprOpt) {
            sawScriptOpt = true;
            if (exprOpt.hasEq) {
              scriptFragments.push({ kind: 'inline', content: exprOpt.eqValue ?? '' });
            } else if (prog.args[i + 1] !== undefined) {
              if (prog.words[i + 2]?.built) return `${prog.program} executes dynamic expression`;
              scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
            } else {
              return `${prog.program} --expression missing script`;
            }
          } else if (fileOpt) {
            sawScriptOpt = true;
            if (fileOpt.hasEq) {
              scriptFragments.push({ kind: 'file', path: fileOpt.eqValue ?? '', built });
            } else if (prog.args[i + 1] !== undefined) {
              const nextIdx = ++i;
              scriptFragments.push({ kind: 'file', path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
            } else {
              return `${prog.program} --file missing script path`;
            }
          } else if (lineLenOpt) {
            if (!lineLenOpt.hasEq && prog.args[i + 1] !== undefined) {
              i += 1;
            }
          } else if (matchesLongOpt(a, '--in-place', 4)) {
            // Optional `=SUFFIX`, consumes no separate token.
          } else if (!a.includes('=') && SED_EXEC_CHECK_BOOL_LONG_FLAGS.has(a)) {
            // Known safe boolean long flag.
          } else {
            return `${prog.program} uses unrecognized or abbreviated long option "${a}"`;
          }
        } else if (a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            if (ch === 'e') {
              sawScriptOpt = true;
              const attached = a.slice(j + 1);
              if (attached.length > 0) {
                scriptFragments.push({ kind: 'inline', content: attached });
              } else if (prog.args[i + 1] !== undefined) {
                if (prog.words[i + 2]?.built) return `${prog.program} executes dynamic expression`;
                scriptFragments.push({ kind: 'inline', content: prog.args[++i]! });
              } else {
                return `${prog.program} -e missing script`;
              }
              break;
            }
            if (ch === 'f') {
              sawScriptOpt = true;
              const attached = a.slice(j + 1);
              if (attached.length > 0) {
                scriptFragments.push({ kind: 'file', path: attached, built });
              } else if (prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                scriptFragments.push({ kind: 'file', path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else {
                return `${prog.program} -f missing script path`;
              }
              break;
            }
            if (ch === 'l') {
              if (j === a.length - 1 && prog.args[i + 1] !== undefined) {
                i += 1;
              }
              break;
            }
            if (ch === 'i') {
              if (j === a.length - 1) {
                // Standalone `-i` (or cluster ending in `i`): BSD `sed` consumes the next token as backup suffix.
                sawBareShortInPlace = true;
              }
              break;
            }
            if (!SED_EXEC_CHECK_BOOL_SHORT_CHARS.has(ch)) {
              return `${prog.program} uses unrecognized short option "-${ch}"`;
            }
          }
        }
      }
      const checkScriptText = (scriptText: string, onlyFlagExec = false): string | undefined => {
        const sedAnalysis = analyzeSedScript(scriptText);
        if (sedAnalysis.hasExec) {
          return `GNU ${prog.program} executes arbitrary shell commands via e / s///e`;
        }
        if (!onlyFlagExec && sedAnalysis.unterminated) {
          return `${prog.program} script has unterminated delimiters or trailing continuation backslash`;
        }
        return undefined;
      };
      if (!sawScriptOpt && positionals.length > 0) {
        const hit0 = checkScriptText(positionals[0]!);
        if (hit0) return hit0;
        if (sawBareShortInPlace) {
          const bsdMode = classifyBsdInPlaceSecondPositional(positionals);
          if (bsdMode !== 'filename') {
            // Inspect positional[1] independently when `positionals[0]` looks like a BSD `-i <suffix>` backup extension.
            const hit1 = checkScriptText(positionals[1]!, bsdMode === 'candidate-script');
            if (hit1) return hit1;
          }
        }
      }
      const resolvedScripts: string[] = [];
      for (const frag of scriptFragments) {
        if (frag.kind === 'inline') {
          resolvedScripts.push(frag.content);
          continue;
        }
        if (frag.built || prog.cwdOpaque || !frag.path || frag.path === '-') {
          return `${prog.program} script file "${frag.path || '-'}" cannot be statically verified`;
        }
        const resolvedScript = normalizeCandidatePath(frag.path, prog.cwd || walkCwd || workspaceRoot || process.cwd(), homeDir);
        if (resolvedScript && wasPathWrittenInCommand(resolvedScript, sedWriteState)) {
          return `${prog.program} script file "${frag.path}" was modified in the same command`;
        }
        const readRes = resolvedScript ? readTextFileBounded(resolvedScript, 256 * 1024) : { ok: false as const };
        if (!readRes.ok) {
          return `${prog.program} script file "${frag.path}" cannot be read`;
        }
        resolvedScripts.push(readRes.content);
      }
      if (resolvedScripts.length > 0) {
        const hit = checkScriptText(resolvedScripts.join('\n'));
        if (hit) return hit;
      }
      recordProgramWritesForScriptCheck(prog, sedWriteState, homeDir);
    }
  }
  return undefined;
}

export class PolicyGate {
  private readonly remembered: RememberedRule[] = [];
  private readonly customNeverRun: CompiledNeverRunPattern[] = [];
  private readonly policyPackRules = new Map<string, readonly CompiledPolicyPackRule[]>();
  private readonly policyPackNeverRun = new Map<string, readonly CompiledNeverRunPattern[]>();
  private readonly ownerApprovals = new Map<string, OwnerApproval[]>();
  private jev?: JevEvaluator | undefined;
  private rawTaintPort?: JudgmentPort | undefined;
  private taintPort?: JudgmentPort | undefined;
  private taintPortEndpoint?: string | undefined;
  private calibrationRecord: GateCalibrationRecord | null;
  private calibrationRecords: readonly GateCalibrationRecord[] | undefined;
  private calibrationEndpoint?: string | undefined;
  private calibrationExplicitlyCleared = false;
  private readonly dataDir?: string | undefined;
  private managedPolicy?: ManagedPolicy | undefined;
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
    readonly managedPolicy?: ManagedPolicy | null | undefined;
    readonly calibrationRecord?: GateCalibrationRecord | null | undefined;
    readonly calibrationRecords?: readonly GateCalibrationRecord[] | undefined;
    readonly dataDir?: string | undefined;
    readonly calibrationEndpoint?: string | undefined;
  }) {
    this.jev = options?.jev;
    this.dataDir = options?.dataDir;
    this.calibrationEndpoint = options?.calibrationEndpoint;
    if (options?.calibrationRecords !== undefined) {
      this.calibrationRecords = [...options.calibrationRecords];
      this.calibrationRecord = options.calibrationRecord !== undefined
        ? options.calibrationRecord
        : (this.calibrationRecords.find((r) => r.passed) ?? null);
    } else if (options?.calibrationRecord !== undefined) {
      this.calibrationRecord = options.calibrationRecord;
      this.calibrationRecords = options.calibrationRecord ? [options.calibrationRecord] : undefined;
      if (options.calibrationRecord === null) {
        this.calibrationExplicitlyCleared = true;
      }
    } else if (options?.dataDir) {
      const diskRecords = loadAllActiveCalibrationRecords(options.dataDir);
      this.calibrationRecords = diskRecords.length > 0 ? diskRecords : undefined;
      this.calibrationRecord = loadActiveCalibrationRecord(options.dataDir);
    } else {
      this.calibrationRecord = GATE_CALIBRATION_RECORD;
      this.calibrationRecords = GATE_CALIBRATION_RECORD ? [GATE_CALIBRATION_RECORD] : undefined;
    }
    this.rawTaintPort = options?.taintPort ? stripCalibratedBands(options.taintPort) : undefined;
    this.taintPort = this.applyActiveCalibrationToPort(
      this.rawTaintPort,
      this.calibrationEndpoint,
      this.calibrationExplicitlyCleared ? undefined : options?.taintPort,
    );
    this.managedPolicy = options?.managedPolicy ?? undefined;
    this.exposure = options?.exposure ?? new ExposureTracker();
    this.taintLedger = options?.taintLedger ?? new UntrustedContentLedger();
    this.ruleStore = options?.ruleStore;
    if (this.ruleStore) {
      for (const rule of this.ruleStore.load()) {
        this.upsertRememberedInMemory(rule);
      }
    }
    for (const p of options?.neverRunPatterns ?? []) {
      this.addNeverRunPattern(p);
    }
  }

  private upsertRememberedInMemory(rule: RememberedRule): void {
    if (rule.id) {
      const existingIdx = this.remembered.findIndex((r) => r.id === rule.id);
      if (existingIdx >= 0) {
        this.remembered[existingIdx] = rule;
        return;
      }
    }
    this.remembered.push(rule);
  }

  private applyActiveCalibrationToPort(
    rawPort: JudgmentPort | undefined,
    endpointOverride?: string | undefined,
    initialPort?: JudgmentPort | undefined,
  ): JudgmentPort | undefined {
    if (!rawPort) return rawPort;
    const effectiveEndpoint = endpointOverride ?? this.taintPortEndpoint ?? this.calibrationEndpoint;
    if (this.calibrationRecords && this.calibrationRecords.length > 0) {
      const calibrated = applyCalibratedRecordsToStakesPorts(rawPort, this.calibrationRecords, {
        ...(effectiveEndpoint !== undefined ? { endpoint: effectiveEndpoint } : {}),
      });
      if (calibrated !== rawPort) return calibrated;
      return initialPort ?? rawPort;
    }
    if (this.calibrationRecord) {
      const calibrated = applyCalibrationToStakesPorts(rawPort, this.calibrationRecord, {
        ...(effectiveEndpoint !== undefined ? { endpoint: effectiveEndpoint } : {}),
      });
      if (calibrated !== rawPort) return calibrated;
      return initialPort ?? rawPort;
    }
    return initialPort ?? rawPort;
  }

  getTaintPort(): JudgmentPort | undefined {
    return this.taintPort;
  }

  getCalibrationRecord(): GateCalibrationRecord | null {
    return this.calibrationRecord;
  }

  getCalibrationEndpoint(): string | undefined {
    return this.calibrationEndpoint;
  }

  setCalibrationRecord(record: GateCalibrationRecord | null | undefined): void {
    this.calibrationRecord = record ?? null;
    this.calibrationRecords = record ? [record] : undefined;
    this.calibrationExplicitlyCleared = record === null || record === undefined;
    this.taintPort = this.applyActiveCalibrationToPort(this.rawTaintPort);
    this.semanticAllowCache.clear();
  }

  /**
   * Live-update calibration records and/or target endpoint (or reload from `dataDir` on disk)
   * without restarting the daemon or reconstructing `PolicyGate`.
   */
  updateCalibration(update: PolicyCalibrationUpdate): GateCalibrationRecord | null {
    if ('endpoint' in update) {
      this.calibrationEndpoint = update.endpoint;
    }
    if (update.reloadFromDisk && this.dataDir) {
      const diskRecords = loadAllActiveCalibrationRecords(this.dataDir);
      this.calibrationRecords = diskRecords.length > 0 ? diskRecords : undefined;
      this.calibrationRecord = loadActiveCalibrationRecord(this.dataDir);
      this.calibrationExplicitlyCleared = this.calibrationRecord === null && !this.calibrationRecords;
    } else if (update.records !== undefined) {
      this.calibrationRecords = [...update.records];
      this.calibrationRecord = update.record !== undefined
        ? update.record
        : (this.calibrationRecords.find((r) => r.passed) ?? null);
      this.calibrationExplicitlyCleared = this.calibrationRecords.length === 0 && this.calibrationRecord === null;
    } else if ('record' in update) {
      this.calibrationRecord = update.record ?? null;
      this.calibrationRecords = update.record ? [update.record] : undefined;
      this.calibrationExplicitlyCleared = this.calibrationRecord === null;
    }
    this.taintPort = this.applyActiveCalibrationToPort(this.rawTaintPort);
    this.semanticAllowCache.clear();
    return this.calibrationRecord;
  }

  /**
   * Grant and register a single-use, payload-bound `OwnerApproval` for an outward action in a session.
   * Subsequent `evaluate()` calls matching `(sessionId, toolName, outgoingFields)` consume it once.
   */
  grantOwnerApproval(input: {
    readonly action: string;
    readonly sessionId: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly ttlMs?: number | undefined;
    readonly nowMs?: number | undefined;
  }): OwnerApproval {
    const grant = mintOwnerApproval(input);
    this.registerOwnerApproval(grant);
    return grant;
  }

  /** Register an existing single-use `OwnerApproval` grant for automatic lookup in `evaluate()`. */
  registerOwnerApproval(approval: OwnerApproval): void {
    const now = Date.now();
    if (
      approval.used
      || typeof approval.grantedAt !== 'number'
      || !Number.isFinite(approval.grantedAt)
      || typeof approval.expiresAt !== 'number'
      || !Number.isFinite(approval.expiresAt)
      || approval.expiresAt < now
    ) {
      return;
    }
    const list = (this.ownerApprovals.get(approval.sessionId) ?? [])
      .filter((entry) => !entry.used && Number.isFinite(entry.expiresAt) && entry.expiresAt >= now);
    list.push(approval);
    if (list.length > MAX_OWNER_APPROVALS_PER_SESSION) {
      list.splice(0, list.length - MAX_OWNER_APPROVALS_PER_SESSION);
    }
    this.ownerApprovals.set(approval.sessionId, list);
  }

  /** Consume a matching unused, unexpired `OwnerApproval` for `(sessionId, action, fields)`, if any. */
  consumeMatchingOwnerApproval(expected: {
    readonly action: string;
    readonly sessionId: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly nowMs?: number | undefined;
  }): OwnerApproval | undefined {
    if (expected.nowMs !== undefined && (typeof expected.nowMs !== 'number' || !Number.isFinite(expected.nowMs))) {
      return undefined;
    }
    const list = this.ownerApprovals.get(expected.sessionId);
    if (!list || list.length === 0) return undefined;
    const now = expected.nowMs ?? Date.now();
    let matched: OwnerApproval | undefined;
    const retained: OwnerApproval[] = [];
    for (const grant of list) {
      if (grant.used || !Number.isFinite(grant.expiresAt) || !(now <= grant.expiresAt)) continue;
      if (!matched) {
        const res = checkOwnerApproval(grant, {
          action: expected.action,
          sessionId: expected.sessionId,
          fields: expected.fields,
          consume: true,
          nowMs: now,
        });
        if (res.ok) {
          matched = grant;
          continue;
        }
      }
      retained.push(grant);
    }
    if (retained.length === 0) {
      this.ownerApprovals.delete(expected.sessionId);
    } else {
      this.ownerApprovals.set(expected.sessionId, retained);
    }
    return matched;
  }

  /** Clear registered single-use `OwnerApproval` grants for a session (or all sessions when omitted). */
  clearOwnerApprovals(sessionId?: string): void {
    if (sessionId === undefined) {
      this.ownerApprovals.clear();
      return;
    }
    this.ownerApprovals.delete(sessionId);
  }

  getManagedPolicy(): ManagedPolicy | undefined {
    return this.managedPolicy;
  }

  setManagedPolicy(policy: ManagedPolicy | null | undefined): void {
    this.managedPolicy = policy ?? undefined;
    this.semanticAllowCache.clear();
  }

  clampPermissionMode(mode: PermissionMode): PermissionMode {
    return applyManagedPolicyToPermissionMode(mode, this.managedPolicy);
  }

  clampAutonomyLevel(level: AutonomyLevel): AutonomyLevel {
    return applyManagedPolicyToAutonomyLevel(level, this.managedPolicy);
  }

  requiresOsContainment(): boolean {
    return this.managedPolicy?.limits?.requireOsContainment === true;
  }

  clearSemanticCache(): void {
    this.semanticAllowCache.clear();
  }

  setTaintPort(port: JudgmentPort | undefined, options?: { readonly endpoint?: string | undefined }): void {
    this.rawTaintPort = port ? stripCalibratedBands(port) : undefined;
    if (options && 'endpoint' in options) {
      this.taintPortEndpoint = options.endpoint;
    }
    this.taintPort = this.applyActiveCalibrationToPort(
      this.rawTaintPort,
      options?.endpoint,
      this.calibrationExplicitlyCleared ? undefined : port,
    );
    this.semanticAllowCache.clear();
  }

  private compileNeverRunPattern(
    input: { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined },
    defaultLabelPrefix: string,
  ): CompiledNeverRunPattern {
    const trimmed = input.pattern.trim();
    if (!trimmed) throw new Error('never-run pattern cannot be empty');
    // Match as literal substring or prefix case-insensitively without ReDoS risk
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'i');
    const id = input.id?.trim() || `nr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const label = input.label?.trim() || `${defaultLabelPrefix} "${trimmed}"`;
    return { id, pattern: trimmed, re, label };
  }

  addNeverRunPattern(input: { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined }): NeverRunPattern {
    const compiled = this.compileNeverRunPattern(input, 'owner never-run rule');
    this.customNeverRun.push(compiled);
    this.semanticAllowCache.clear();
    return { id: compiled.id, pattern: compiled.pattern, label: compiled.label };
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

  /**
   * Register volatile in-memory policy-pack rules and never-run patterns for `packId`.
   * Never persists rules into `ruleStore` (SQLite `permission_rules`) and never leaks
   * pack patterns into `listNeverRunPatterns()` (owner `permissions.neverRun` settings).
   * Packs at trust tier `'limited'` (default) may ONLY register restrictive (`deny`, `ask`, `neverRun`) rules.
   */
  setPolicyPackRules(
    packId: string,
    rules: readonly PolicyPackRule[],
    neverRunPatterns?: readonly (string | { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined })[],
    options?: { readonly trustTier?: 'trusted' | 'limited' | undefined },
  ): void {
    const cleanPackId = packId.trim();
    if (!cleanPackId) throw new Error('policy pack ID cannot be empty');
    const trustTier = options?.trustTier ?? 'limited';

    const byId = new Map<string, CompiledPolicyPackRule>();
    let seq = 0;
    for (const rule of rules) {
      seq += 1;
      const toolName = rule.toolName.trim();
      if (!toolName) continue;
      if (rule.scope === 'once') continue;
      if (rule.action === 'allow' && trustTier !== 'trusted') {
        throw new Error(
          `Policy pack "${cleanPackId}" at trust tier "${trustTier}" cannot register "allow" rules; only restrictive ("deny", "ask", neverRun) rules are permitted.`,
        );
      }
      const id = rule.id?.trim() || `ppack_${cleanPackId}_${seq}`;
      const compiled: CompiledPolicyPackRule = {
        id,
        packId: cleanPackId,
        scope: rule.scope ?? 'always',
        ...(rule.sessionId !== undefined ? { sessionId: rule.sessionId } : {}),
        ...(rule.workspaceRoot !== undefined ? { workspaceRoot: rule.workspaceRoot } : {}),
        toolName,
        ...(rule.commandPrefix !== undefined ? { commandPrefix: rule.commandPrefix } : {}),
        ...(rule.pathPrefix !== undefined ? { pathPrefix: rule.pathPrefix } : {}),
        action: rule.action,
        ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
      };
      byId.set(id, compiled);
    }

    const compiledNeverRun: CompiledNeverRunPattern[] = [];
    let nrSeq = 0;
    for (const item of neverRunPatterns ?? []) {
      nrSeq += 1;
      const rawPattern = typeof item === 'string' ? item : item.pattern;
      if (!rawPattern.trim()) continue;
      const compiled = this.compileNeverRunPattern(
        typeof item === 'string'
          ? { id: `ppack_nr_${cleanPackId}_${nrSeq}`, pattern: item, label: `Policy pack ${cleanPackId}` }
          : {
              id: item.id?.trim() || `ppack_nr_${cleanPackId}_${nrSeq}`,
              pattern: item.pattern,
              label: item.label?.trim() || `Policy pack ${cleanPackId}`,
            },
        `policy pack ${cleanPackId} never-run rule`,
      );
      compiledNeverRun.push(compiled);
    }

    if (byId.size > 0) {
      this.policyPackRules.set(cleanPackId, [...byId.values()]);
    } else {
      this.policyPackRules.delete(cleanPackId);
    }
    if (compiledNeverRun.length > 0) {
      this.policyPackNeverRun.set(cleanPackId, compiledNeverRun);
    } else {
      this.policyPackNeverRun.delete(cleanPackId);
    }
    this.semanticAllowCache.clear();
  }

  /** Clear all volatile in-memory policy-pack rules and never-run patterns owned by `packId`. */
  clearPolicyPackRules(packId: string): boolean {
    const removedRules = this.policyPackRules.delete(packId);
    const removedNeverRun = this.policyPackNeverRun.delete(packId);
    if (removedRules || removedNeverRun) {
      this.semanticAllowCache.clear();
      return true;
    }
    return false;
  }

  listPolicyPackRules(packId?: string): readonly PolicyPackRule[] {
    if (packId !== undefined) {
      return [...(this.policyPackRules.get(packId) ?? [])];
    }
    const all: PolicyPackRule[] = [];
    for (const list of this.policyPackRules.values()) {
      for (const rule of list) all.push(rule);
    }
    return all;
  }

  listPolicyPackNeverRunPatterns(packId?: string): NeverRunPattern[] {
    const mapEntry = (list: readonly CompiledNeverRunPattern[]): NeverRunPattern[] =>
      list.map(({ id, pattern, label }) => ({ id, pattern, label }));
    if (packId !== undefined) {
      return mapEntry(this.policyPackNeverRun.get(packId) ?? []);
    }
    const all: NeverRunPattern[] = [];
    for (const list of this.policyPackNeverRun.values()) {
      for (const item of list) all.push({ id: item.id, pattern: item.pattern, label: item.label });
    }
    return all;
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
      this.upsertRememberedInMemory(rule);
    }
    for (const rule of sessionRules) {
      this.upsertRememberedInMemory(rule);
    }
    this.semanticAllowCache.clear();
  }

  revokeRule(id: string): boolean {
    let removedMemory = false;
    for (let i = this.remembered.length - 1; i >= 0; i -= 1) {
      if (this.remembered[i]!.id === id) {
        this.remembered.splice(i, 1);
        removedMemory = true;
      }
    }
    const removedPersisted = this.ruleStore?.revoke?.(id) ?? false;
    if (removedMemory || removedPersisted) {
      this.semanticAllowCache.clear();
    }
    return removedMemory || removedPersisted;
  }

  private validateAllowPathPrefix(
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
      this.pathMatchesPrefix(normHome, lexPrefix)
      || this.pathMatchesPrefix(realHome, lexPrefix)
      || this.pathMatchesPrefix(normHome, realPrefix)
      || this.pathMatchesPrefix(realHome, realPrefix)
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
        this.pathMatchesPrefix(wsLex, lexPrefix)
        || this.pathMatchesPrefix(wsReal, lexPrefix)
        || this.pathMatchesPrefix(wsLex, realPrefix)
        || this.pathMatchesPrefix(wsReal, realPrefix)
      ) {
        return { ok: false };
      }
    } else if (scope === 'always' && isRelative) {
      return { ok: false };
    }
    return { ok: true, lexPrefix, realPrefix };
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
    let canonicalPathPrefix = rule.pathPrefix;
    if (rule.action === 'allow' && rule.pathPrefix !== undefined) {
      const homeDir = process.env['HOME']?.trim() || homedir();
      const validated = this.validateAllowPathPrefix(rule.pathPrefix, rule.workspaceRoot, rule.scope, homeDir);
      if (!validated.ok) {
        // Refuse to store overbroad (`/`, `~`, `$HOME`, workspace-root `.`) or unresolved relative `allow` path prefixes.
        return;
      }
      canonicalPathPrefix = validated.lexPrefix;
    }
    const stored: RememberedRule = {
      ...rule,
      ...(canonicalPathPrefix !== undefined ? { pathPrefix: canonicalPathPrefix } : {}),
      id: rule.id ?? `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    this.upsertRememberedInMemory(stored);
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

  private snippetMatchesCommandPrefix(snippet: string, prefix: string): boolean {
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

  private canonicalizeWorkspaceRoot(ws: string): { readonly lex: string; readonly real: string } {
    const lex = resolve(ws);
    let real = lex;
    try {
      real = resolvePathThroughSymlinks(lex);
    } catch {
      // keep lexical path
    }
    return { lex, real };
  }

  private workspaceRootsMatch(ruleWs: string | undefined, reqWs: string): boolean {
    if (!ruleWs || !ruleWs.trim()) return false;
    const a = this.canonicalizeWorkspaceRoot(ruleWs);
    const b = this.canonicalizeWorkspaceRoot(reqWs);
    return a.lex === b.lex || a.real === b.real;
  }

  private matchMemory(
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny',
    precomputed?: {
      readonly cmdCandidates?: readonly string[] | undefined;
      readonly candidateCwds?: readonly string[] | undefined;
    },
  ): RememberedRule | undefined {
    return this.matchRulesFromList(this.remembered, req, filterAction, precomputed);
  }

  private matchPolicyPackRules(
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny' | 'ask',
    precomputed?: {
      readonly cmdCandidates?: readonly string[] | undefined;
      readonly candidateCwds?: readonly string[] | undefined;
    },
  ): CompiledPolicyPackRule | undefined {
    if (this.policyPackRules.size === 0) return undefined;
    const allPackRules: CompiledPolicyPackRule[] = [];
    for (const rules of this.policyPackRules.values()) {
      for (const rule of rules) allPackRules.push(rule);
    }
    if (allPackRules.length === 0) return undefined;
    return this.matchRulesFromList(allPackRules, req, filterAction, precomputed);
  }

  private matchRulesFromList<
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
      if (rule.scope === 'workspace' && !this.workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) continue;
      if (rule.scope === 'session' && rule.sessionId !== req.sessionId) continue;
      if (rule.action === 'allow') {
        if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req.rawInput)) continue;
        if (rule.scope === 'workspace' && rule.workspaceRoot) {
          const { lex: wsLex, real: wsReal } = this.canonicalizeWorkspaceRoot(rule.workspaceRoot);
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
            return (this.pathMatchesPrefix(absWd, wsLex) || this.pathMatchesPrefix(absWd, wsReal))
              && this.pathMatchesPrefix(realWd, wsReal);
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
          const matchedProgram = !matchedCandidate && programs.some((prog) => this.programMatchesDenyCommandPrefix(prog, prefix));
          const matchedEmbeddedCode =
            !matchedCandidate
            && !matchedProgram
            && codeSnippets.some((snippet) => this.snippetMatchesCommandPrefix(snippet, prefix));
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
          const validated = this.validateAllowPathPrefix(rule.pathPrefix, rule.workspaceRoot, rule.scope, homeDir);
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
              return this.pathMatchesPrefix(abs, lexPrefix) && this.pathMatchesPrefix(real, normPrefix);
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
      if (rule.scope === 'workspace' && this.workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) return rule;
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
    // Defense-in-depth (D1-44): when a wrapper aborted early on an unrecognized or abbreviated option
    // (e.g. `nice --10 sh -c 'cd / && rm -rf .'`, `env --ig sh -c ...`, `gdb --ex '!rm -rf /'`),
    // recover and walk trailing command operands / debugger shell hooks so built-in hard safety rails
    // still enforce hard `deny` even in default `yolo` mode.
    if (astUnread) {
      const WRAPPER_RECOVERY_PROGS = new Set([
        'nice', 'env', 'sudo', 'doas', 'timeout', 'ionice', 'chrt', 'taskset', 'stdbuf',
        'nohup', 'setsid', 'strace', 'ltrace', 'bwrap', 'proot', 'firejail', 'unshare',
        'nsenter', 'chroot', 'systemd-run', 'su', 'runuser', 'watch', 'flock', 'script',
        'time', 'command', 'builtin', 'exec', 'busybox', 'chronic', 'unbuffer', 'caffeinate',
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
              if (
                a === '-ex' || a === '--ex' || a === '-iex' || a === '--iex'
                || a === '--eval-command' || a === '--init-eval-command'
              ) {
                expr = prog.args[i + 1];
                if (expr !== undefined) i += 1;
              } else if (
                a.startsWith('--ex=') || a.startsWith('--iex=')
                || a.startsWith('--eval-command=') || a.startsWith('--init-eval-command=')
              ) {
                expr = a.slice(a.indexOf('=') + 1);
              }
              if (expr) {
                const trimmedExpr = expr.trim();
                const shellBody = trimmedExpr.startsWith('!')
                  ? trimmedExpr.slice(1)
                  : /^(?:shell|sh)\s+/i.test(trimmedExpr)
                    ? trimmedExpr.replace(/^(?:shell|sh)\s+/i, '')
                    : undefined;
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
              if (a === '-o' || a === '--one-line' || a === '-O' || a === '--one-line-before-file') {
                expr = prog.args[i + 1];
                if (expr !== undefined) i += 1;
              } else if (a.startsWith('--one-line=') || a.startsWith('--one-line-before-file=')) {
                expr = a.slice(a.indexOf('=') + 1);
              }
              if (expr) {
                const trimmedExpr = expr.trim();
                let shellBody: string | undefined;
                if (trimmedExpr.startsWith('!')) {
                  shellBody = trimmedExpr.slice(1);
                } else if (/^platform\s+shell\s+/i.test(trimmedExpr)) {
                  let rest = trimmedExpr.replace(/^platform\s+shell\s+/i, '');
                  while (/^-(?:[A-Za-z]\S*|--[A-Za-z-]+(?:=\S+)?)\s+/.test(rest)) {
                    if (/^--\s+/.test(rest)) {
                      rest = rest.replace(/^--\s+/, '');
                      break;
                    }
                    rest = rest.replace(/^-(?:[A-Za-z]\S*|--[A-Za-z-]+(?:=\S+)?)\s+/, '');
                  }
                  shellBody = rest;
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
    const activeCustomNeverRun: CompiledNeverRunPattern[] = [...this.customNeverRun];
    for (const list of this.policyPackNeverRun.values()) {
      for (const item of list) activeCustomNeverRun.push(item);
    }
    if (activeCustomNeverRun.length > 0) {
      for (const { re, pattern, label } of activeCustomNeverRun) {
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
    }
    return undefined;
  }

  async evaluate(rawReq: PolicyRequest): Promise<PolicyDecision> {
    // Enforce OS-native ManagedPolicy ceilings BEFORE any mode-based fast-paths (e.g. YOLO or Just-Vibes).
    const effectiveMode = applyManagedPolicyToPermissionMode(rawReq.mode, this.managedPolicy);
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
      this.managedPolicy?.limits?.requireOsContainment === true
      && (effectiveRiskClass === 'exec' || hasShellCommands)
      && req.sandboxed !== true
    ) {
      return {
        action: 'deny',
        reason: `Managed policy (${this.managedPolicy.organization}) requires OS sandbox containment for execution; unsandboxed execution is blocked.`,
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

    // 0b. Explicit remembered & policy-pack DENY rules MUST run BEFORE Step 0e (`reachesProductPastGate` -> `ask`)
    //     so an explicit `deny` rule is never downgraded into a user-approvable `ask` (unless yolo).
    if (req.mode !== 'yolo') {
      const memDeny = this.matchMemory(req, 'deny', { cmdCandidates, candidateCwds });
      if (memDeny) {
        return { action: 'deny', reason: `Matched remembered ${memDeny.scope} deny rule for ${req.toolName}.`, decidedBy: 'memory' };
      }
      const packDeny = this.matchPolicyPackRules(req, 'deny', { cmdCandidates, candidateCwds });
      if (packDeny) {
        return {
          action: 'deny',
          reason: packDeny.reason || `Blocked by policy pack "${packDeny.packId}" deny rule for ${req.toolName}.`,
          decidedBy: 'rule',
        };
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
      const isNonOwner = req.turnInputParty?.party === 'other';
      const mustDeny = req.mode === 'plan' || isNonOwner;
      return {
        action: mustDeny ? 'deny' : 'ask',
        reason: isNonOwner
          ? `Non-owner session cannot access GoodVibes internals: ${productReach.reason ?? 'Action reaches GoodVibes state.'}`
          : `Product-reach guard: ${productReach.reason ?? 'Action reaches GoodVibes internals and requires explicit owner confirmation.'}`,
        decidedBy: 'rule',
        reachesProduct: true,
        ...(!mustDeny ? { hardBoundary: true } : {}),
      };
    }

    // 1. Destructive command rail (applies BEFORE Plan mode too; yolo may override non-catastrophic commands).
    if (cmdCandidates.length > 0) {
      for (const { test, label } of DESTRUCTIVE_COMMAND_PATTERNS) {
        if (cmdCandidates.some((c) => test(c))) {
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
      expandedTargetPaths.some((p) => pathMatchesSensitivePattern(p))
      || expandedCmdPaths.some((p) => pathMatchesSensitivePattern(p))
      || cmdCandidates.some((c) => pathMatchesSensitivePattern(c));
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
      && (effectiveRiskClass === 'write' || effectiveRiskClass === 'exec' || effectiveRiskClass === 'admin' || hasShellCommands)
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

    // 2. Plan mode strictly permits safe read-only operations (while still honoring policy-pack `ask` rules).
    if (req.mode === 'plan') {
      const canAllowRead =
        (effectiveRiskClass === 'read' && !detectUnrecoverableFileOps(req.rawInput))
        || (effectiveRiskClass === 'exec' && allCommandsReadOnly);
      if (canAllowRead) {
        const planPackAsk = this.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds });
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
          const explicitApprovalCheck = req.ownerApproval
            ? checkOwnerApproval(req.ownerApproval, {
                action: req.toolName,
                sessionId: req.sessionId,
                fields: concreteFields,
              })
            : { ok: false as const, reason: '' };
          const storedApprovalMatched = !explicitApprovalCheck.ok
            && this.consumeMatchingOwnerApproval({
              action: req.toolName,
              sessionId: req.sessionId,
              fields: concreteFields,
            }) !== undefined;
          const approvalOk = explicitApprovalCheck.ok || storedApprovalMatched;
          if (!approvalOk) {
            const findings = await findContentTaint(
              req.outgoingFields,
              this.taintLedger.getSources(req.sessionId),
              {
                port: this.taintPort,
                signal: req.signal,
                exactMatchFields: req.exactMatchFields ?? exactMatchFieldsForOutgoing(req.outgoingFields),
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
          const unrecoverable = detectUnrecoverableDeletion(walked.programs, walked.assignments);
          if (unrecoverable) {
            return {
              action: 'ask',
              reason: `Confirm ${unrecoverable} (unrecoverable deletion rail).`,
              decidedBy: 'rule',
              hardBoundary: true,
            };
          }
          const catastrophicSysOp = hasCatastrophicSystemOpInPrograms(walked.programs, cwd, walked.assignments);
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

    // 3b2. Volatile policy-pack ASK rules enforce explicit confirmation even in Just-Vibes mode.
    const packAsk = this.matchPolicyPackRules(req, 'ask', { cmdCandidates, candidateCwds });
    if (packAsk) {
      return {
        action: 'ask',
        reason: packAsk.reason || `Policy pack "${packAsk.packId}" requires confirmation for ${req.toolName}.`,
        decidedBy: 'rule',
        hardBoundary: true,
      };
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
    if (!hasSecondaryDifferingCommand) {
      const packAllow = this.matchPolicyPackRules(req, 'allow', { cmdCandidates, candidateCwds });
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
    if (effectiveRiskClass === 'exec' && allCommandsReadOnly) {
      return { action: 'allow', reason: 'Read-only inspection command approved by Jev fast-path.', decidedBy: 'rule' };
    }

    if (this.jev) {
      const normalizedCommand = allRawCommands.length > 0
        ? [...new Set(allRawCommands.map((c) => c.trim()))].join(' ; ')
        : req.command;
      const allowCacheEligible = effectiveRiskClass !== 'exec' && !hasShellCommands;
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
              ...(res.hardBoundary || res.fallbackAutonomyLevel === 'low' ? { hardBoundary: true } : {}),
              ...(res.fallbackAutonomyLevel !== undefined ? { fallbackAutonomyLevel: res.fallbackAutonomyLevel } : {}),
              ...(res.modelUnavailableReason !== undefined ? { modelUnavailableReason: res.modelUnavailableReason } : {}),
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
      hardBoundary: true,
      fallbackAutonomyLevel: 'low',
      modelUnavailableReason: 'unconfigured',
    };
  }
}
