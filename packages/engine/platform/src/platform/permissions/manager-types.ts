import { AsyncLocalStorage } from 'node:async_hooks';
import { decisionModelPolicyState } from '@goodvibes/engine/errors';
import type { EntryType, JudgmentPort } from '@goodvibes/judgment';
import type { getConfigSnapshot } from '../config/index.js';
import type { PermissionsToolConfig } from '../config/schema.js';
import type { BoundaryCheckName } from '../gate/boundary.js';
import type { CallClass, CallRuleFact, OwnerOnlyKind } from '../gate/classify.js';
import type { GatePresetName } from '../gate/presets.js';
import type { HookDispatcher } from '../hooks/index.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/index.js';
import type { DecisionOtlpConfig } from '../runtime/permissions/decision-otlp.js';
import type { PolicyRuntimeState } from '../runtime/permissions/policy-runtime.js';
import type { PolicyRule } from '../runtime/permissions/types.js';
import { OWNER_ADDRESS_CONFIG_KEYS } from '../security/owner-identity.js';
import type { UntrustedContentLedger } from '../security/untrusted-content.js';
import type { PreparedToolCall, ToolRegistry } from '../tools/registry.js';
import type { ToolDefinition } from '../types/tools.js';
import type { AutonomousChoiceProjection, AutonomousChoiceProjectionOwner } from './autonomous-input-projection.js';
import type { AutonomousToolChoices, AutonomousToolRevision, AutonomousToolSource } from './autonomous.js';
import type { CapabilityCommandsResolver } from './capability-commands.js';
import type { PermissionModeInForce } from './decision-model-readiness.js';
import { toolDecisionOf } from './denial.js';
import type { ExternalRequestEvidence } from './external-request-evidence.js';
import type { HeldForOwnerLedger } from './held-for-owner.js';
import type { JevDecisionLedger } from './jev-decisions.js';
import type { PermissionAttribution, PermissionExecutionOptions, PermissionRequestHandler } from './prompt.js';
import type {
  PermissionCategory,
  PermissionCheckResult,
  PermissionDecisionReasonCode,
  PermissionDecisionSource,
  PermissionRequestAnalysis,
} from './types.js';
import type { UserPermissionRuleStore } from './user-rule-store.js';

/**
 * The slice of config the permission layer reads, `.permissions` and nothing
 * else.
 *
 * `getConfigSnapshot` returns the whole `GoodVibesConfig`, and this alias used
 * to be exactly that, so `PermissionConfigReader` declared a dependency on
 * every config domain in the product while its two consumers read
 * `getSnapshot().permissions`. A stand-in reader had to produce all fifty-odd
 * domains to satisfy it. The real implementation avoids those unrelated reads:
 * `createPermissionConfigReader` uses the manager-owned permission frame when
 * available, with a full-snapshot fallback for readers that only implement the
 * legacy configuration interface.
 */
export type PermissionConfigSnapshot = Readonly<Pick<ReturnType<typeof getConfigSnapshot>, 'permissions'>>;

/** What the manager needs from the durable rule store; older embeddings may omit the optional members. */
export type PermissionRuleStoreAccess = Pick<UserPermissionRuleStore, 'rules' | 'add'>
  & Partial<Pick<UserPermissionRuleStore, 'init' | 'awaitReady' | 'getPublicationRevision' | 'committedRevision' | 'remember' | 'rememberedRules' | 'evaluationRules'>>;

export interface PermissionConfigReader {
  /** Settle already-visible owner disk generations before capturing authority. Never called from a retained currentness check. */
  flushPendingChanges?(): void;
  /** Coherent owner-held frame. Must read owned state without invoking observers or host callbacks. */
  getAutonomousSnapshot?(): Readonly<{ permissions: PermissionConfigSnapshot['permissions']; autoApprove: boolean; directory: string | null; incarnation?: number }>;
  isAutoApproveEnabled(): boolean;
  /**
   * Whether a decision model works for the mode in force: it is set up to
   * answer (gate/presets.ts `decisionModelReady`), and, when the mode is the
   * shipped default rather than one the owner chose, a calibration run
   * measured the gate's decisions on it (gate/calibration.ts). `chosen`: the
   * mode in force was chosen for this session (Shift+Tab, a hosted session's
   * mode), which counts as the owner's choice like a saved one. A set model
   * counts as working only while it answers; `assumeAnswering` takes it as
   * answering through a failure episode, for comparing modes across one
   * decision. Absent counts as ready.
   */
  isDecisionModelReady?(chosen?: boolean, assumeAnswering?: boolean): boolean;
  /** Why the mode in force differs from a chosen mode, read from the same settings (decision-model-readiness.ts). Absent: no reason is given. */
  describeModeInForce?(chosen: GatePresetName, explicitlyChosen: boolean): PermissionModeInForce;
  getSnapshot(): PermissionConfigSnapshot;
  getWorkingDirectory(): string | null;
  /**
   * What the settings file of the project this decision is for sets for `key` itself (admitted: never looser than
   * the host's), when the decision is for a project other than the settings owner's own; undefined otherwise. A
   * session's chosen mode is held to it: the stricter of the two is in force.
   */
  projectLayerSetting?(key: string): unknown;
  /**
   * One setting's current value, for the loosening rule of a settings write
   * (undefined when unknown; the rule then reads the strictest baseline).
   */
  getSetting?(key: string): unknown;
  /**
   * The value a credential setting's `goodvibes://secrets/` reference stands
   * for, read from this machine's own secret store (no request), or null. The
   * owner's webhook destinations are kept as references, so the recipient
   * check reads what they name.
   */
  readStoredReference?(reference: string): string | null;
  /**
   * The `telemetry.decisionOtlp*` keys, as the exporter's own config shape.
   *
   * A method of its own rather than three more domains on
   * {@link PermissionConfigSnapshot}, so the narrowing above survives: a
   * stand-in reader that does not care about decision export omits this and
   * exports nothing, which is also the shipped default.
   */
  getDecisionOtlpConfig?(): DecisionOtlpConfig;
}

/** How the gate learns who is asking and what the turn has read. */
export interface GateOptions {
  /** Bookkeeping bounds; the defaults are far beyond any one turn. Tests lower them. */
  readonly bookkeepingLimits?: { readonly ownerRevisions?: number; readonly retiredClaims?: number } | undefined;
  /** Explicit null declares no workspace policy. Explicit undefined refuses
   * non-read effects; absent property preserves raw embedding compatibility. */
  readonly workspaceTrust?: (Pick<import('../runtime/workspace-trust.js').WorkspaceTrustManager, 'prepareAutonomousConstraint'>
    & Partial<Pick<import('../runtime/workspace-trust.js').WorkspaceTrustManager, 'isRestricted'>>) | null | undefined;
  /**
   * The trust of another project's folder, for a decision made for that
   * project (permissions/call-project.ts): a daemon deciding for a turn in a
   * project reads that project's trust, never its own folder's. Absent: every
   * decision reads `workspaceTrust`.
   */
  readonly workspaceTrustFor?: ((projectRoot: string) => GateOptions['workspaceTrust']) | undefined;
  /** Trusted host alternatives; never populated from model-authored executable prose. */
  readonly autonomousChoices?: ((sourceId: string) => AutonomousToolChoices) | undefined;
  /**
   * The surface the current turn's instruction came from (gate/surface-authority.ts);
   * defaults to the turn boundary's record (security/turn-boundary.ts).
   * Returning undefined means the owner gave the instruction directly.
   */
  readonly surfaceOf?: (() => string | undefined) | undefined;
  /** The untrusted-content ledger; the process ledger when absent. */
  readonly ledger?: UntrustedContentLedger | undefined;
  /** Where just-vibes holds calls for the owner; the process's ledger when absent. */
  readonly heldForOwner?: HeldForOwnerLedger | undefined;
  /** Where the calls Jev decides are kept for the owner's `/decisions`; the process's ledger when absent. */
  readonly jevDecisions?: JevDecisionLedger | undefined;
}

/** A host-bound decision for the selected execution mode and exact current action. */
export interface AutonomousPermissionAdmission {
  readonly result: PermissionCheckResult;
  readonly revision?: AutonomousToolRevision | undefined;
  readonly revisionIds: readonly string[];
  /** Call once, synchronously after the final reentrant hook and before the body. */
  claim(): void;
}

export interface AutonomousPermissionOptions extends PermissionExecutionOptions {
  /** Opaque, detached adapter evidence; never an authority override. */
  readonly externalRequestEvidence?: ExternalRequestEvidence | undefined;
  readonly decoratePort?: ((port: JudgmentPort) => JudgmentPort) | undefined;
  /** Handle minted by this manager before any logical-call preparation. */
  readonly choiceProjection?: AutonomousChoiceProjection | undefined;
  readonly sourceOf: () => AutonomousToolSource;
  readonly consumedRevisions?: readonly string[];
  readonly permittedRevisionIds?: readonly string[];
  readonly schemaRevision?: string;
  readonly preparationDecisionIds?: readonly string[];
  readonly assertPrepared?: () => void;
  /** Exact registry-owned call. Required to authenticate a strict tool body. */
  readonly preparedCall?: Readonly<{ registry: ToolRegistry; call: PreparedToolCall }> | undefined;
  /**
   * The owner confirmed this exact call in person: a form they filled in and
   * answered yes to (`ToolRegistry.executeOwnerConfirmed`). A fact (a deny
   * rule, plan mode, a refused decision) still decides; nobody is asked again.
   */
  readonly ownerConfirmed?: boolean | undefined;
  /**
   * The session the call belongs to. Every remembered answer, owner-only key
   * and allowed recipient the admission reads or writes is kept under it, so
   * "allow for this session" holds in that session and nowhere else. Absent
   * for a call that belongs to no session.
   */
  readonly sessionId?: string | undefined;
}

/**
 * Owned fields from the already captured autonomous authority frame. The rule
 * lists are not copied into it: the frame holds their publication revisions,
 * which the admission's check compares, and the rules are matched from their
 * owners' compiled lists.
 */
export interface AutonomousPermissionOwner {
  readonly directory: string | null;
  readonly policyEnabled: boolean;
}

export type AutonomousPermissionReading = Readonly<{
  frame: AutonomousPermissionOwner;
  assertCurrent(): void;
}>;

/** One call as the safety decision reads it, after classification. */
export interface SafetyInput {
  readonly callId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly category: PermissionCategory;
  /** The classified result: a fact's decision, or a not-refused placeholder for owner-only and judgment calls. */
  readonly policyResult: PermissionCheckResult;
  readonly decided: CallClass;
  readonly mode: GatePresetName;
  readonly signal: AbortSignal | undefined;
  readonly assertCurrent: () => void;
  readonly workingDirectory: string | undefined;
  readonly source?: AutonomousToolSource;
  readonly sourceId: string;
  readonly actionRevision: string;
  readonly authorityRevision: string;
  readonly authoritySnapshot: EntryType;
  readonly supportingIds?: readonly string[];
  readonly decoratePort?: ((port: JudgmentPort) => JudgmentPort) | undefined;
  readonly attribution?: PermissionAttribution | undefined;
  /** The call acts on what the daemon holds, in no project folder (hostDecides, outsideFolder): the folder's trust is not asked. */
  readonly outsideFolder?: boolean | undefined;
  /** The owner confirmed this exact call in person; their confirmation is the approval. */
  readonly ownerConfirmed?: boolean | undefined;
  /** Where the call sends as the owner (callRecipients): an answer to a new recipient covers these for the session. */
  readonly recipients?: readonly string[] | undefined;
  /** The host alternatives (revise) and resume conditions (defer) defined for this call, offered to Jev. */
  readonly choices?: AutonomousToolChoices | undefined;
}

export interface SafetyOutcome {
  readonly result: PermissionCheckResult;
  readonly recordClaim?: () => void;
  readonly revision?: AutonomousToolRevision;
}

/** What one decision already holds about a call, before classification. */
export interface CallFactInput {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly category: PermissionCategory;
  readonly mode: GatePresetName;
  readonly surface: string | undefined;
  readonly definition: ToolDefinition | undefined;
  readonly ownerOnly: OwnerOnlyKind | undefined;
  /** What made it the owner's, in words, when the kind's plain words would name another cause (classify.ts `ownerOnlyCause`). */
  readonly ownerOnlyBecause?: string | undefined;
  readonly directory: string | null;
  /** What the decision's one rule lookup found (ruleFactOf). */
  readonly rule: CallRuleFact | undefined;
  readonly untrustedRead: boolean;
  /** The registry's prepared call was declared read-only by its tool's own projection. */
  readonly declaredReadOnly?: boolean | undefined;
  /** The act a door runs as already decided for its caller (`ToolRegistry.executeOwnerConfirmed`). */
  readonly ownerConfirmed?: boolean | undefined;
}

/** A session answer or saved rule that matched a call. */
export interface RememberedDecision {
  readonly approved: boolean;
  /** `ask`: the owner's standing "always ask me" rule; neither an allow nor a denial. */
  readonly effect: PolicyRule['effect'];
  readonly source: PermissionDecisionSource;
  readonly reason: PermissionDecisionReasonCode;
  /** What the answer or rule covers, as the agent is told it. */
  readonly description: string;
  /** Set when the answer was the owner's to an item only the owner decides. */
  readonly ownerOnly?: OwnerOnlyKind | undefined;
  assertCurrent(): void;
}

export interface AuthorityRevisions {
  readonly assertOwners: () => void;
  readonly assertSettings: () => void;
}

export interface OwnerRevisionRecord {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly authority: EntryType;
}

export interface ManagerDependencies {
  readonly requestPermission: PermissionRequestHandler;
  readonly configReader: PermissionConfigReader;
  readonly policyRuntimeState: Pick<PolicyRuntimeState, 'recordPermissionRequest' | 'recordPermissionDecision' | 'getRegistry'>;
  readonly hookDispatcher: Pick<HookDispatcher, 'fire'> | null;
  readonly featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null;
  readonly userRuleStore: PermissionRuleStoreAccess | null;
  readonly gate: GateOptions;
}

export interface ManagerSharedState {
  capabilityCommands: CapabilityCommandsResolver | null;
  readonly autonomousChoiceProjections: AutonomousChoiceProjectionOwner;
  readonly autonomousPending: Set<string>;
  readonly autonomousEpochs: Map<string, number>;
  readonly autonomousClaims: Set<string>;
  /** The settings baseline of a source whose call the owner answered in person, taken when they answered (admitAutonomous). */
  readonly ownerAnsweredRevisions: Map<string, AuthorityRevisions>;
  /** Claims of settled calls, oldest first; the only claims that may ever be forgotten. */
  readonly retiredClaims: Set<string>;
  readonly ownerRevisions: Map<string, OwnerRevisionRecord>;
  ownerRevisionSequence: number;
  /**
   * Explicit session-tier decisions only; durable rules are always matched live.
   * Read live by each decision rather than captured in the admission frame: a
   * grant recorded from an owner's answer must not invalidate the very call
   * that answer admitted, and an added grant only affects later decisions.
   */
  readonly sessionApprovals: Map<string, boolean>;
  sessionApprovalRevision: number;
  /** Recipients the owner allowed for the rest of a session, keyed `<session>|<recipient>`. */
  readonly allowedRecipients: Set<string>;
  /**
   * The owner's answer to an agent call the gate put to them, keyed by its tasks,
   * until the delegation check of that call takes it (askDelegation): the owner is asked
   * about one delegation once, not by the gate and then again by the check.
   */
  readonly answeredDelegations: Map<string, { readonly approved: boolean; readonly reason?: string }>;
  /** Set only inside `steady`: a set decision model is taken as answering. */
  assumeAnswering: boolean;
}

/** The result layer and reason codes for a rule fact, by where the rule came from. */
export const RULE_LAYERS: Readonly<Record<CallRuleFact['source'], readonly [PermissionDecisionSource, PermissionDecisionReasonCode, PermissionDecisionReasonCode, boolean]>> = {
  'tool-setting': ['config_policy', 'config_allow', 'config_deny', false],
  limit: ['config_policy', 'config_allow', 'config_deny', false],
  'managed-policy': ['managed_policy', 'managed_policy_allow', 'managed_policy_deny', false],
  session: ['session_override', 'session_cached_allow', 'session_cached_deny', true],
  'user-rule': ['user_rule', 'user_rule_allow', 'user_rule_deny', true],
};

/** Owner tool denials are independent of which safe execution mode judges risk. */
export const TOOL_CONFIG_KEYS: Readonly<Record<string, keyof PermissionsToolConfig>> = {
  read: 'read', write: 'write', edit: 'edit', exec: 'exec', find: 'find', fetch: 'fetch',
  analyze: 'analyze', inspect: 'inspect', agent: 'agent', state: 'state', workflow: 'workflow',
  registry: 'registry', goodvibes_context: 'state', goodvibes_settings: 'write', delegate: 'delegate', mcp: 'mcp',
};

/** The reason code each boundary refusal is reported under (a judgment-input refusal has its own path). */
export const BOUNDARY_REFUSAL_CODES: Readonly<Record<Exclude<BoundaryCheckName, 'judgment-input'>, PermissionDecisionReasonCode>> = {
  catastrophic: 'boundary_catastrophic',
  'surface-authority': 'boundary_surface_authority',
  'card-details': 'boundary_card_details',
  'outward-effect': 'boundary_outward_effect',
};

/**
 * The settings that name where the owner sends things to themselves: their mail addresses,
 * their notification webhooks and the default recipients their surfaces deliver
 * to. A recipient found here is the owner's own destination, not a new one.
 */
export const OWNER_DESTINATION_KEYS: readonly string[] = [
  ...OWNER_ADDRESS_CONFIG_KEYS, 'notifications.webhookUrls', 'surfaces.googleChat.webhookUrl',
  'surfaces.signal.defaultRecipient', 'surfaces.whatsapp.defaultRecipient', 'surfaces.telephony.defaultRecipient',
];

/** Owner-edited revisions waiting for re-admission; the oldest is dropped (and would be asked again) past this. */
export const OWNER_REVISION_CAPACITY = 10_000;

/**
 * Settled calls whose claim is still remembered so a replay of the same call is
 * refused. A source id is one (session, turn, call) tuple, so it can only be
 * presented again within its own turn; a claim is forgotten only after this many
 * LATER calls have settled, far more than any one turn can issue.
 */
export const RETIRED_CLAIM_RETENTION = 4_096;

/** The hosted session whose call is being decided, so a session-tier answer stays with it. */
export const sessionOfCheck = new AsyncLocalStorage<string | undefined>();

/** The session the permission decision being made is for, when its caller named one: an ask raised in it is that session's. */
export function sessionOfPermissionDecision(): string | undefined {
  return sessionOfCheck.getStore();
}

export function buildPermissionResult(
  approved: boolean,
  persisted: boolean,
  sourceLayer: PermissionDecisionSource,
  reasonCode: PermissionDecisionReasonCode,
  analysis: PermissionRequestAnalysis,
  extra: Partial<PermissionCheckResult> = {},
): PermissionCheckResult {
  const policy = decisionModelPolicyState();
  return {
    ...extra,
    approved,
    persisted,
    sourceLayer,
    reasonCode,
    analysis,
    ...(policy.operation === 'no-decision-model' ? { decisionPolicy: policy } : {}),
    decision: toolDecisionOf({
      approved,
      reasonCode,
      sourceLayer,
      userReason: extra.userReason,
      detail: extra.detail,
      decision: extra.decision,
      autonomousDecision: extra.autonomousDecision,
    }),
  };
}
